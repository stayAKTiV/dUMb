import { createServer as createHttpServer } from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, extname, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { generateCandidates, generateCropPlan, PROFILES, canTransition, normalizeAspect } from './core.mjs';
import { analyzeMedia, generatePoster, probeMedia, renderClip, sourceExtension, trackManualSubject } from './media.mjs';
import { JsonStore, publicProject } from './store.mjs';
import { buildObservationCropPlan, detectVideoSubjects } from './vision/index.mjs';

const RIGHTS = new Set(['ORIGINAL', 'LICENSED', 'AUTHORIZED', 'PUBLIC_DOMAIN', 'CREATIVE_COMMONS', 'FAIR_USE_REVIEW', 'FAIR_DEALING_REVIEW', 'UNKNOWN', 'RESTRICTED']);
const HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_ORIGINS = new Set(['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:8788', 'http://127.0.0.1:8788']);
const INCOMPLETE_JOB_STATES = new Set(['INGESTED', 'PROBING', 'PREPARING', 'ANALYSING', 'DETECTING_SUBJECTS', 'TRACKING', 'GENERATING_CANDIDATES', 'RENDER_QUEUED', 'RENDERING', 'VALIDATING']);

function json(response, statusCode, payload, headers = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', ...headers });
  response.end(body);
}

function errorResponse(response, error) {
  const code = Number.isInteger(error.statusCode) ? error.statusCode : 400;
  json(response, code, { error: error.message || 'Request failed' });
}

async function readJson(request, maxBytes = 1024 * 1024) {
  const buffers = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Object.assign(new Error('JSON request exceeds 1 MB'), { statusCode: 413 });
    buffers.push(chunk);
  }
  if (bytes === 0) return {};
  try { return JSON.parse(Buffer.concat(buffers).toString('utf8')); }
  catch { throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 }); }
}

function ensureUUID(value, label) {
  if (!UUID.test(value ?? '')) throw Object.assign(new Error(`${label} is invalid`), { statusCode: 400 });
  return value;
}

function sanitizeFilename(value) {
  const last = String(value ?? '').split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const clean = last.replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 180);
  return clean || 'untitled-video';
}

function configuredOrigins(value = process.env.DUMB_ENGINE_ALLOWED_ORIGINS ?? '') {
  const origins = new Set(DEFAULT_ORIGINS);
  for (const entry of value.split(',')) {
    const origin = entry.trim();
    if (!origin) continue;
    let parsed;
    try { parsed = new URL(origin); }
    catch { throw new Error(`Invalid UI origin in DUMB_ENGINE_ALLOWED_ORIGINS: ${origin}`); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) {
      throw new Error(`DUMB_ENGINE_ALLOWED_ORIGINS entries must be exact HTTP(S) origins without paths: ${origin}`);
    }
    origins.add(origin);
  }
  return origins;
}

function contentDisposition(name, kind = 'attachment') {
  const safe = sanitizeFilename(name);
  const fallback = safe.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function fail(message, statusCode = 400) { throw Object.assign(new Error(message), { statusCode }); }

function mediaContentType(name) {
  return {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg',
  }[extname(name).toLowerCase()] ?? 'application/octet-stream';
}

function sendFile(request, response, filePath, downloadName, corsHeaders = {}, disposition = 'attachment') {
  stat(filePath).then((info) => {
    if (!info.isFile()) return json(response, 404, { error: 'Media file is not available' }, corsHeaders);
    const rangeHeader = request.headers.range;
    const headers = {
      ...corsHeaders,
      'accept-ranges': 'bytes', 'content-type': mediaContentType(downloadName),
      'content-disposition': contentDisposition(downloadName, disposition), 'cache-control': 'no-store',
    };
    if (!rangeHeader) {
      response.writeHead(200, { ...headers, 'content-length': info.size });
      createReadStream(filePath).pipe(response);
      return;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match) return json(response, 416, { error: 'Invalid byte range' }, { ...corsHeaders, 'content-range': `bytes */${info.size}` });
    let start = match[1] ? Number(match[1]) : Math.max(0, info.size - Number(match[2]));
    let end = match[2] && match[1] ? Number(match[2]) : info.size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= info.size) {
      return response.writeHead(416, { ...corsHeaders, 'content-range': `bytes */${info.size}` }).end();
    }
    end = Math.min(end, info.size - 1);
    response.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${info.size}` });
    createReadStream(filePath, { start, end }).pipe(response);
  }).catch((error) => {
    if (!response.headersSent) json(response, 404, { error: 'Media file is not available' }, corsHeaders);
  });
}

function validateProjectName(value) {
  if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > 120) fail('Project name must contain 1 to 120 characters');
  return value.trim();
}

function setJobState(job, state, progress, message) {
  if (job.status !== state && !canTransition(job.status, state)) {
    throw new Error(`Invalid processing state transition: ${job.status} → ${state}`);
  }
  job.status = state;
  job.progress = Math.max(0, Math.min(100, Math.round(progress)));
  job.message = message;
  job.updatedAt = new Date().toISOString();
}

function createPublicJob(job) {
  const { errorPath, ...safe } = job;
  return safe;
}

export async function createEngineServer({ dataDir = process.env.DUMB_ENGINE_DATA_DIR ?? join(process.env.HOME ?? process.cwd(), '.dumb', 'intelligent-clipping'), maxUploadBytes = Number(process.env.DUMB_ENGINE_MAX_UPLOAD_BYTES ?? 20 * 1024 ** 3), allowedOrigins = configuredOrigins(), vision = {} } = {}) {
  const root = resolve(dataDir);
  const store = await new JsonStore(root).init();
  const detectSubjects = vision.detectVideoSubjects ?? detectVideoSubjects;
  const trackSubject = vision.trackManualSubject ?? trackManualSubject;
  const planObservationCrop = vision.buildObservationCropPlan ?? buildObservationCropPlan;
  for (const job of await store.listJobs()) {
    if (!INCOMPLETE_JOB_STATES.has(job.status)) continue;
    await store.mutateJob(job.id, (record) => {
      record.status = 'FAILED';
      record.message = 'Interrupted by local engine restart; retry this operation from the project.';
      record.error = 'The local processing worker stopped before this job completed.';
      record.updatedAt = new Date().toISOString();
    });
  }
  const active = new Map();
  const server = createHttpServer((request, response) => {
    void route(request, response).catch((error) => {
      if (response.headersSent) { response.destroy(); return; }
      errorResponse(response, error);
    });
  });

  function sourcePaths(projectId, sourceId, ext) {
    const dir = join(root, 'projects', projectId);
    return {
      dir,
      source: join(dir, 'sources', `${sourceId}${ext}`),
      poster: join(dir, 'posters', `${sourceId}.jpg`),
      exports: join(dir, 'exports'),
    };
  }

  async function setProgress(jobId, state, progress, message) {
    await store.mutateJob(jobId, (job) => setJobState(job, state, progress, message));
  }

  async function cancelStaleJob(jobId, message) {
    await store.mutateJob(jobId, (job) => {
      if (job.status === 'CANCELLED' || ['FAILED', 'READY_FOR_REVIEW', 'EXPORTED'].includes(job.status)) return;
      job.status = 'CANCELLED';
      job.message = message;
      job.completedAt = new Date().toISOString();
    });
  }

  async function cancelCandidateWork(sourceId, candidateId, message) {
    const jobs = await store.listJobs({ sourceId });
    for (const job of jobs) {
      if (job.candidateId !== candidateId || !['AUTO_DETECTION', 'TRACKING', 'RENDER'].includes(job.kind) || !INCOMPLETE_JOB_STATES.has(job.status)) continue;
      active.get(job.id)?.abort();
      await store.mutateJob(job.id, (record) => {
        if (!INCOMPLETE_JOB_STATES.has(record.status)) return;
        record.status = 'CANCELLED';
        record.message = message;
        record.completedAt = new Date().toISOString();
      });
    }
  }

  async function runAnalysis(job) {
    const controller = new AbortController();
    active.set(job.id, controller);
    try {
      const located = await store.findSource(job.sourceId);
      if (!located) fail('Source not found', 404);
      const { source, project } = located;
      await setProgress(job.id, 'PROBING', 5, 'Rechecking the imported source metadata.');
      const metadata = await probeMedia(source.filePath);
      await setProgress(job.id, 'PREPARING', 12, 'Generating a real preview poster and sampled-frame representation.');
      const paths = sourcePaths(project.id, source.id, sourceExtension(source.originalFilename));
      await generatePoster(source.filePath, paths.poster);
      await setProgress(job.id, 'ANALYSING', 20, 'Measuring scene changes, frame-to-frame visual activity, and audio energy.');
      const analysis = await analyzeMedia(source.filePath, metadata, {
        signal: controller.signal,
        onProgress: ({ progress, message }) => { void setProgress(job.id, 'ANALYSING', progress, message); },
      });
      await setProgress(job.id, 'GENERATING_CANDIDATES', 80, 'Scoring measured source signals; automatic person detection is available per candidate in Clip Studio.');
      await setProgress(job.id, 'GENERATING_CANDIDATES', 87, 'Scoring actual sampled signals with the selected content profile.');
      const candidates = generateCandidates({
        sourceId: source.id, duration: metadata.duration, profile: project.profile, signals: analysis.signals,
      });
      for (const candidate of candidates) candidate.rightsStatus = project.rights.status;
      await store.mutateSource(source.id, (record) => {
        record.metadata = metadata;
        record.posterPath = paths.poster;
        record.analysis = { ...analysis, scenes: analysis.signals.filter((row) => row.sceneChange).map((row) => row.time), status: 'COMPLETE' };
        record.candidates = candidates;
        record.state = 'READY_FOR_REVIEW';
      });
      await setProgress(job.id, 'READY_FOR_REVIEW', 100, `${candidates.length} candidate(s) were scored from sampled media signals.`);
      await store.mutateJob(job.id, (record) => { record.completedAt = new Date().toISOString(); record.result = { candidateCount: candidates.length }; });
    } catch (error) {
      const current = await store.getJob(job.id);
      if (current?.status === 'CANCELLED' || controller.signal.aborted) return;
      await store.mutateJob(job.id, (record) => {
        record.status = 'FAILED'; record.progress = record.progress; record.message = 'Analysis failed'; record.error = error.message; record.updatedAt = new Date().toISOString();
      }).catch(() => {});
      await store.mutateSource(job.sourceId, (source) => { source.state = 'FAILED'; source.failure = error.message; }).catch(() => {});
    } finally { active.delete(job.id); }
  }

  async function runTracking(job, candidateId, region, seedTime, aspect, requestedRange, startingAspect) {
    const controller = new AbortController();
    active.set(job.id, controller);
    try {
      const located = await store.findSource(job.sourceId);
      const candidate = located?.source.candidates.find((item) => item.id === candidateId);
      if (!located || !candidate) fail('Candidate not found', 404);
      const range = requestedRange ?? { start: candidate.start, end: candidate.end };
      const activeJob = await store.getJob(job.id);
      if (activeJob?.status === 'CANCELLED' || controller.signal.aborted) return;
      if (candidate.start !== range.start || candidate.end !== range.end) {
        await cancelStaleJob(job.id, 'Candidate boundaries changed before tracking began; start tracking again.');
        return;
      }
      await setProgress(job.id, 'TRACKING', 3, 'Matching the operator-selected grayscale template across decoded frames.');
      const track = await trackSubject(located.source.filePath, {
        region, seedTime, start: range.start, end: range.end,
        sourceWidth: located.source.metadata.width, sourceHeight: located.source.metadata.height,
        signal: controller.signal,
        onProgress: ({ progress, message }) => { void setJobProgress(job.id, progress, message); },
      });
      const plan = generateCropPlan(track.keyframes, {
        sourceWidth: located.source.metadata.width, sourceHeight: located.source.metadata.height, aspect, mode: 'single_subject_follow',
      });
      let committed = false;
      await store.update((state) => {
        const project = state.projects.find((item) => item.sources.some((source) => source.id === job.sourceId));
        const source = project?.sources.find((item) => item.id === job.sourceId);
        const target = source?.candidates.find((item) => item.id === candidateId);
        const currentJob = state.jobs.find((item) => item.id === job.id);
        if (!target || !currentJob || currentJob.status === 'CANCELLED' || controller.signal.aborted || target.start !== range.start || target.end !== range.end || (target.aspect !== startingAspect && target.aspect !== aspect)) return;
        target.track = track;
        target.cropPlan = plan;
        target.aspect = aspect;
        target.trackingConfidence = track.meanConfidence;
        target.cropWarnings = [...track.warnings, ...plan.warnings];
        setJobState(currentJob, 'READY_FOR_REVIEW', 100, `Tracked ${track.keyframes.length} decoded frames; mean template confidence ${Math.round(track.meanConfidence * 100)}%.`);
        currentJob.result = { candidateId, keyframes: track.keyframes.length, meanConfidence: track.meanConfidence };
        currentJob.completedAt = new Date().toISOString();
        committed = true;
      });
      if (!committed && !controller.signal.aborted) await cancelStaleJob(job.id, 'Candidate boundaries or framing changed during tracking; start tracking again.');
    } catch (error) {
      const current = await store.getJob(job.id);
      if (current?.status === 'CANCELLED' || controller.signal.aborted) return;
      await store.mutateJob(job.id, (record) => { record.status = 'FAILED'; record.error = error.message; record.message = 'Tracking failed'; record.updatedAt = new Date().toISOString(); }).catch(() => {});
    } finally { active.delete(job.id); }
  }

  async function runDetection(job, candidateId, sampleFps = 1, requestedRange) {
    const controller = new AbortController();
    active.set(job.id, controller);
    try {
      const located = await store.findSource(job.sourceId);
      const candidate = located?.source.candidates.find((item) => item.id === candidateId);
      if (!located || !candidate) fail('Candidate not found', 404);
      const range = requestedRange ?? { start: candidate.start, end: candidate.end };
      const activeJob = await store.getJob(job.id);
      if (activeJob?.status === 'CANCELLED' || controller.signal.aborted) return;
      if (candidate.start !== range.start || candidate.end !== range.end) {
        await cancelStaleJob(job.id, 'Candidate boundaries changed before detection began; run detection again.');
        return;
      }
      const detection = await detectSubjects(located.source.filePath, {
        start: range.start, end: range.end,
        sourceWidth: located.source.metadata.width, sourceHeight: located.source.metadata.height,
        sampleFps, signal: controller.signal,
        onProgress: ({ progress, message }) => { void setProgress(job.id, 'DETECTING_SUBJECTS', progress, message).catch(() => {}); },
      });
      const visible = detection.tracks.reduce((sum, track) => sum + track.visibleFrames, 0);
      let committed = false;
      await store.update((state) => {
        const project = state.projects.find((item) => item.sources.some((source) => source.id === job.sourceId));
        const source = project?.sources.find((item) => item.id === job.sourceId);
        const target = source?.candidates.find((item) => item.id === candidateId);
        const currentJob = state.jobs.find((item) => item.id === job.id);
        if (!target || !currentJob || currentJob.status === 'CANCELLED' || controller.signal.aborted || target.start !== range.start || target.end !== range.end) return;
        target.subjectDetection = detection;
        delete target.selectedSubjectTrackId;
        delete target.framingMode;
        if (target.cropPlan?.source === 'automatic') {
          delete target.cropPlan;
          target.trackingConfidence = null;
          target.cropWarnings = [];
        }
        setJobState(currentJob, 'READY_FOR_REVIEW', 100, `Detected ${detection.tracks.length} short-term person track(s) across ${detection.sampleCount} sampled frames.`);
        currentJob.result = { candidateId, trackCount: detection.tracks.length, visibleObservations: visible, sampleCount: detection.sampleCount, modelId: detection.modelId, modelVersion: detection.modelVersion };
        currentJob.completedAt = new Date().toISOString();
        committed = true;
      });
      if (!committed && !controller.signal.aborted) await cancelStaleJob(job.id, 'Candidate boundaries changed during automatic detection; run detection again.');
    } catch (error) {
      const current = await store.getJob(job.id);
      if (current?.status === 'CANCELLED' || controller.signal.aborted) return;
      await store.mutateJob(job.id, (record) => { record.status = 'FAILED'; record.error = error.message; record.message = 'Automatic subject detection failed'; record.updatedAt = new Date().toISOString(); }).catch(() => {});
    } finally { active.delete(job.id); }
  }

  async function setJobProgress(jobId, progress, message) {
    await store.mutateJob(jobId, (job) => { if (job.status === 'TRACKING' || job.status === 'RENDERING') { job.progress = Math.max(0, Math.min(98, Math.round(progress))); job.message = message; } });
  }

  async function runRender(job, candidateId, aspect) {
    const controller = new AbortController();
    active.set(job.id, controller);
    try {
      const located = await store.findSource(job.sourceId);
      const candidate = located?.source.candidates.find((item) => item.id === candidateId);
      if (!located || !candidate) fail('Candidate not found', 404);
      await setProgress(job.id, 'RENDERING', 5, 'Encoding the approved clip with FFmpeg.');
      const outputId = randomUUID();
      const paths = sourcePaths(located.project.id, located.source.id, sourceExtension(located.source.originalFilename));
      const fileName = `${sanitizeFilename(located.project.name)}-${Math.round(candidate.start)}s-${aspect.replace(':', 'x')}-${outputId.slice(0, 8)}.mp4`;
      const outputPath = join(paths.exports, outputId, fileName);
      const result = await renderClip({
        sourcePath: located.source.filePath, destinationPath: outputPath, candidate,
        cropPlan: candidate.cropPlan, aspect, hasAudio: located.source.metadata.hasAudio, signal: controller.signal,
        onProgress: ({ stage, progress, message }) => { void setJobProgress(job.id, progress, message); if (stage === 'VALIDATING') void store.mutateJob(job.id, (record) => { if (record.status === 'RENDERING') setJobState(record, 'VALIDATING', progress, message); }); },
      });
      const exportRecord = {
        id: outputId, jobId: job.id, sourceId: located.source.id, candidateId, projectId: located.project.id,
        fileName, filePath: result.path, status: 'EXPORTED', aspect, width: result.metadata.width, height: result.metadata.height,
        duration: result.metadata.duration, sizeBytes: result.sizeBytes, hasAudio: result.metadata.hasAudio,
        metadata: result.metadata, validatedAt: result.validatedAt, createdAt: new Date().toISOString(), rightsStatus: located.project.rights.status,
      };
      await store.mutateProject(located.project.id, (project) => { project.exports.push(exportRecord); });
      await store.mutateSource(located.source.id, (source) => {
        source.state = 'EXPORTED';
        source.exports ??= [];
        source.exports.push(outputId);
      });
      await setProgress(job.id, 'VALIDATING', 96, 'Output decoded and validated; recording verified metadata.');
      await store.mutateJob(job.id, (record) => {
        setJobState(record, 'EXPORTED', 100, 'Output decoded and validated; export is ready.');
        record.completedAt = new Date().toISOString();
        record.result = { exportId: outputId, width: result.metadata.width, height: result.metadata.height, duration: result.metadata.duration };
      });
    } catch (error) {
      const current = await store.getJob(job.id);
      if (current?.status === 'CANCELLED' || controller.signal.aborted) return;
      await store.mutateJob(job.id, (record) => { record.status = 'FAILED'; record.error = error.message; record.message = 'Render or validation failed'; record.updatedAt = new Date().toISOString(); }).catch(() => {});
    } finally { active.delete(job.id); }
  }

  async function route(request, response) {
    const origin = request.headers.origin;
    if (origin && !allowedOrigins.has(origin)) return json(response, 403, { error: 'This local engine accepts requests only from an approved local dUMb UI origin.' });
    const cors = origin ? { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS', 'access-control-allow-headers': 'content-type,x-file-name', 'access-control-expose-headers': 'content-range,accept-ranges,content-length', vary: 'Origin' } : {};
    if (request.method === 'OPTIONS') { response.writeHead(204, cors).end(); return; }
    const url = new URL(request.url, 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const method = request.method;
    const headers = cors;

    if (method === 'GET' && url.pathname === '/api/health') {
      json(response, 200, { healthy: true, engine: 'dUMb Intelligent Clipping Engine', runtime: 'local-node-ffmpeg', version: '0.1.0', profiles: Object.keys(PROFILES) }, headers); return;
    }
    if (method === 'GET' && url.pathname === '/api/profiles') { json(response, 200, { profiles: PROFILES }, headers); return; }
    if (method === 'GET' && url.pathname === '/api/projects') {
      const projects = await store.listProjects();
      json(response, 200, { projects: projects.map(publicProject) }, headers); return;
    }
    if (method === 'POST' && url.pathname === '/api/projects') {
      const body = await readJson(request);
      const name = validateProjectName(body.name);
      const project = await store.createProject({ name, profile: body.profile ?? 'biography' });
      json(response, 201, { project: publicProject(project) }, headers); return;
    }

    if (parts[0] === 'api' && parts[1] === 'projects' && parts[2]) {
      const projectId = ensureUUID(parts[2], 'Project ID');
      if (method === 'GET' && parts.length === 3) {
        const project = await store.getProject(projectId);
        if (!project) fail('Project not found', 404);
        json(response, 200, { project: publicProject(project) }, headers); return;
      }
      if (method === 'GET' && parts[3] === 'jobs' && parts.length === 4) {
        const project = await store.getProject(projectId);
        if (!project) fail('Project not found', 404);
        const jobs = (await store.listJobs({ projectId })).sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));
        json(response, 200, { jobs: jobs.map(createPublicJob) }, headers); return;
      }
      if (method === 'PATCH' && parts[3] === 'rights') {
        const body = await readJson(request);
        if (!RIGHTS.has(body.status)) fail('Rights status is not supported');
        const project = await store.mutateProject(projectId, (record) => {
          record.rights = { ...record.rights, ...body, status: body.status, reviewedAt: new Date().toISOString() };
          for (const source of record.sources) for (const candidate of source.candidates ?? []) candidate.rightsStatus = record.rights.status;
        });
        json(response, 200, { project: publicProject(await store.getProject(projectId)) }, headers); return;
      }
      if (method === 'POST' && parts[3] === 'sources' && parts.length === 4) {
        const project = await store.getProject(projectId);
        if (!project) fail('Project not found', 404);
        let requestedName = request.headers['x-file-name'] ?? 'untitled-video';
        try { requestedName = decodeURIComponent(requestedName); } catch { /* keep a malformed encoded name safely sanitized below */ }
        const originalFilename = sanitizeFilename(requestedName);
        const sourceId = randomUUID();
        const paths = sourcePaths(projectId, sourceId, sourceExtension(originalFilename));
        await mkdir(dirname(paths.source), { recursive: true, mode: 0o700 });
        let bytes = 0;
        const limiter = new Transform({ transform(chunk, encoding, callback) {
          bytes += chunk.length;
          callback(bytes > maxUploadBytes ? Object.assign(new Error(`Media file exceeds the ${Math.round(maxUploadBytes / 1024 ** 3)} GB configured limit`), { statusCode: 413 }) : null, chunk);
        } });
        try {
          await pipeline(request, limiter, createWriteStream(paths.source, { flags: 'wx', mode: 0o600 }));
          if (bytes < 64) fail('The selected file is empty or too small to be valid video', 415);
          const metadata = await probeMedia(paths.source);
          const source = {
            id: sourceId, projectId, originalFilename, sizeBytes: bytes, extension: extname(originalFilename),
            filePath: paths.source, posterPath: null, metadata, state: 'INGESTED',
            importedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), description: '',
            sourceTitle: '', sourceUrl: '', rightsHolder: '', licence: '', territory: '', acquiredAt: null,
            operator: '', usageNotes: '', supportingEvidence: '', rightsStatus: project.rights.status,
            analysis: null, candidates: [], exports: [],
          };
          await store.mutateProject(projectId, (record) => record.sources.push(source));
          json(response, 201, { source: { ...source, filePath: undefined, posterPath: undefined, hasMediaFile: true, mediaUrl: `/api/sources/${sourceId}/file`, posterUrl: null } }, headers); return;
        } catch (error) {
          await rm(paths.source, { force: true }).catch(() => {});
          throw error;
        }
      }
    }

    if (parts[0] === 'api' && parts[1] === 'sources' && parts[2]) {
      const sourceId = ensureUUID(parts[2], 'Source ID');
      const located = await store.findSource(sourceId);
      if (!located) fail('Source not found', 404);
      if (method === 'GET' && parts[3] === 'file') { sendFile(request, response, located.source.filePath, located.source.originalFilename, headers, 'inline'); return; }
      if (method === 'GET' && parts[3] === 'poster') {
        if (!located.source.posterPath) fail('Poster is not available yet', 404);
        const file = await stat(located.source.posterPath);
        response.writeHead(200, { ...headers, 'content-type': 'image/jpeg', 'content-length': file.size, 'cache-control': 'no-store' });
        createReadStream(located.source.posterPath).pipe(response); return;
      }
      if (method === 'GET' && parts.length === 3) {
        const { filePath, posterPath, ...source } = located.source;
        json(response, 200, { source: { ...source, hasMediaFile: true, mediaUrl: `/api/sources/${sourceId}/file`, posterUrl: posterPath ? `/api/sources/${sourceId}/poster` : null } }, headers); return;
      }
      if (method === 'POST' && parts[3] === 'analyze') {
        const existing = (await store.listJobs({ sourceId })).find((job) => ['PROBING', 'PREPARING', 'ANALYSING', 'DETECTING_SUBJECTS', 'GENERATING_CANDIDATES'].includes(job.status));
        if (existing) { json(response, 202, { job: createPublicJob(existing) }, headers); return; }
        const job = { id: randomUUID(), kind: 'ANALYSIS', projectId: located.project.id, sourceId, status: 'INGESTED', progress: 0, message: 'Analysis queued', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        await store.addJob(job);
        void runAnalysis(job);
        json(response, 202, { job: createPublicJob(job) }, headers); return;
      }
    }

    if (method === 'GET' && parts[0] === 'api' && parts[1] === 'jobs' && parts[2]) {
      const job = await store.getJob(ensureUUID(parts[2], 'Job ID'));
      if (!job) fail('Job not found', 404);
      json(response, 200, { job: createPublicJob(job) }, headers); return;
    }
    if (method === 'POST' && parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'cancel') {
      const jobId = ensureUUID(parts[2], 'Job ID');
      const job = await store.getJob(jobId);
      if (!job) fail('Job not found', 404);
      const controller = active.get(jobId);
      if (['EXPORTED', 'FAILED', 'CANCELLED'].includes(job.status)) fail(`This job is already ${job.status.toLowerCase()}.`);
      controller?.abort();
      await store.mutateJob(jobId, (record) => { record.status = 'CANCELLED'; record.message = 'Cancelled by the operator'; record.updatedAt = new Date().toISOString(); });
      json(response, 200, { cancelled: true }, headers); return;
    }

    if (parts[0] === 'api' && parts[1] === 'candidates' && parts[2]) {
      const candidateId = ensureUUID(parts[2], 'Candidate ID');
      const found = await findCandidate(store, candidateId);
      if (!found) fail('Candidate not found', 404);
      const { project, source, candidate } = found;
      if (method === 'PATCH' && parts.length === 3) {
        const body = await readJson(request);
        let boundariesChanged = false;
        await store.mutateSource(source.id, (record) => {
          const current = record.candidates.find((item) => item.id === candidateId);
          if (body.start !== undefined || body.end !== undefined) {
            const start = body.start ?? current.start;
            const end = body.end ?? current.end;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > record.metadata.duration) fail('Clip boundaries must be within the source duration');
            boundariesChanged = start !== current.start || end !== current.end;
            current.start = start; current.end = end; current.duration = end - start;
            if (boundariesChanged) {
              delete current.track;
              delete current.cropPlan;
              delete current.subjectDetection;
              delete current.selectedSubjectTrackId;
              delete current.framingMode;
              current.trackingConfidence = null;
              current.cropWarnings = [];
              current.reviewStatus = 'PENDING';
            }
          }
          if (body.aspect !== undefined) {
            normalizeAspect(body.aspect);
            current.aspect = body.aspect;
            if (current.cropPlan && current.cropPlan.aspect !== body.aspect) {
              delete current.cropPlan;
              current.trackingConfidence = null;
              current.cropWarnings = [];
            }
          }
          if (body.notes !== undefined) { if (typeof body.notes !== 'string' || body.notes.length > 2000) fail('Review notes must be at most 2,000 characters'); current.notes = body.notes; }
          if (body.reviewStatus !== undefined) {
            if (!['PENDING', 'APPROVED', 'REJECTED', 'REVISION'].includes(body.reviewStatus)) fail('Review status is not supported');
            current.reviewStatus = body.reviewStatus;
            current.reviewedAt = new Date().toISOString();
          }
          current.rightsStatus = project.rights.status;
        });
        if (boundariesChanged) await cancelCandidateWork(source.id, candidateId, 'Candidate boundaries changed; this job was cancelled and must be rerun.');
        const latest = await findCandidate(store, candidateId);
        json(response, 200, { candidate: latest.candidate }, headers); return;
      }
      if (method === 'POST' && parts[3] === 'track') {
        const body = await readJson(request);
        const aspect = body.aspect ?? candidate.aspect ?? '9:16';
        normalizeAspect(aspect);
        const job = { id: randomUUID(), kind: 'TRACKING', projectId: project.id, sourceId: source.id, candidateId, status: 'DETECTING_SUBJECTS', progress: 0, message: 'Subject tracking queued', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        await store.addJob(job);
        void runTracking(job, candidateId, body.region, body.seedTime ?? candidate.start, aspect, { start: candidate.start, end: candidate.end }, candidate.aspect);
        json(response, 202, { job }, headers); return;
      }
      if (method === 'POST' && parts[3] === 'detect') {
        const body = await readJson(request);
        const sampleFps = body.sampleFps ?? 1;
        if (!Number.isFinite(sampleFps) || sampleFps < 0.5 || sampleFps > 2) fail('Detection sampling rate must be between 0.5 and 2 frames per second.');
        const activeDetection = (await store.listJobs({ sourceId: source.id })).find((item) => item.candidateId === candidateId && item.kind === 'AUTO_DETECTION' && item.status === 'DETECTING_SUBJECTS');
        if (activeDetection) { json(response, 202, { job: createPublicJob(activeDetection) }, headers); return; }
        const job = { id: randomUUID(), kind: 'AUTO_DETECTION', projectId: project.id, sourceId: source.id, candidateId, status: 'DETECTING_SUBJECTS', progress: 0, message: 'Loading local human-detection model', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        await store.addJob(job);
        void runDetection(job, candidateId, sampleFps, { start: candidate.start, end: candidate.end });
        json(response, 202, { job: createPublicJob(job) }, headers); return;
      }
      if (method === 'POST' && parts[3] === 'automatic-framing') {
        const body = await readJson(request);
        const aspect = body.aspect ?? candidate.aspect ?? '9:16';
        normalizeAspect(aspect);
        const mode = body.mode ?? 'full_body_follow';
        if (!['full_body_follow', 'performer_follow'].includes(mode)) fail('Automatic framing mode is not supported.');
        if (typeof body.trackId !== 'string' || body.trackId.length > 80) fail('A detected subject track ID is required.');
        const detection = candidate.subjectDetection;
        if (!detection) fail('Detect people in this candidate before selecting an automatic target.');
        const track = detection.tracks.find((item) => item.trackId === body.trackId);
        if (!track) fail('The selected person track is not part of this candidate’s latest detection.');
        const cropPlan = planObservationCrop(track, {
          sourceWidth: source.metadata.width, sourceHeight: source.metadata.height, aspect, mode,
        });
        await store.mutateSource(source.id, (record) => {
          const target = record.candidates.find((item) => item.id === candidateId);
          if (!target || target.start !== candidate.start || target.end !== candidate.end || target.subjectDetection?.generatedAt !== detection.generatedAt) {
            fail('Candidate boundaries or detections changed; refresh the candidate before applying automatic framing.', 409);
          }
          target.selectedSubjectTrackId = track.trackId;
          target.framingMode = mode;
          target.cropPlan = cropPlan;
          target.aspect = aspect;
          target.trackingConfidence = track.meanConfidence;
          target.cropWarnings = [...track.warnings, ...cropPlan.warnings];
        });
        const latest = await findCandidate(store, candidateId);
        json(response, 200, { candidate: latest.candidate }, headers); return;
      }
      if (method === 'POST' && parts[3] === 'render') {
        if (candidate.reviewStatus !== 'APPROVED') fail('Approve this candidate before rendering.');
        const body = await readJson(request);
        const aspect = body.aspect ?? candidate.aspect ?? candidate.cropPlan?.aspect ?? '9:16';
        normalizeAspect(aspect);
        if (!candidate.cropPlan) fail('Track a selected subject and review its crop path before rendering.');
        if (candidate.cropPlan.aspect !== aspect) fail('Run tracking again for the selected output aspect ratio before rendering.');
        const currentRenders = (await store.listJobs({ sourceId: source.id })).filter((item) => item.candidateId === candidateId && item.kind === 'RENDER' && ['RENDER_QUEUED', 'RENDERING', 'VALIDATING'].includes(item.status));
        if (currentRenders.length) fail('A render for this candidate is already queued or running.');
        const job = { id: randomUUID(), kind: 'RENDER', projectId: project.id, sourceId: source.id, candidateId, status: 'RENDER_QUEUED', progress: 0, message: 'Render queued', aspect, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        await store.addJob(job);
        void runRender(job, candidateId, aspect);
        json(response, 202, { job }, headers); return;
      }
    }

    if (method === 'GET' && url.pathname === '/api/exports') {
      const projects = await store.listProjects();
      const exports = projects.flatMap((project) => project.exports.map(({ filePath, ...asset }) => ({ ...asset, fileUrl: `/api/exports/${asset.id}/file`, projectName: project.name })));
      json(response, 200, { exports }, headers); return;
    }
    if (method === 'GET' && parts[0] === 'api' && parts[1] === 'exports' && parts[2] && parts[3] === 'file') {
      const exportId = ensureUUID(parts[2], 'Export ID');
      const projects = await store.listProjects();
      for (const project of projects) {
        const asset = project.exports.find((item) => item.id === exportId);
        if (asset) { sendFile(request, response, asset.filePath, asset.fileName, headers); return; }
      }
      fail('Export not found', 404);
    }

    json(response, 404, { error: 'Route not found' }, headers);
  }

  return { server, store, root, active };
}

async function findCandidate(store, candidateId) {
  const projects = await store.listProjects();
  for (const project of projects) {
    for (const source of project.sources) {
      const candidate = source.candidates?.find((item) => item.id === candidateId);
      if (candidate) return { project, source, candidate };
    }
  }
  return null;
}

export function listenEngine(server, host = process.env.DUMB_ENGINE_HOST ?? '127.0.0.1', port = Number(process.env.DUMB_ENGINE_PORT ?? 8788)) {
  if (!HOSTS.has(host)) throw new Error('The processing service must bind to loopback (127.0.0.1, ::1, or localhost) to protect local media files.');
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolvePromise(server.address()));
  });
}
