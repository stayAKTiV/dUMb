import { createServer as createHttpServer } from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, extname, join, resolve, basename, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { generateCandidates, generateCropPlan, PROFILES, canTransition, normalizeAspect } from './core.mjs';
import { analyzeMedia, generatePoster, probeMedia, renderClip, sourceExtension, trackManualSubject } from './media.mjs';
import { detectPeopleInSource, trackPerformerInWindow } from './vision/pipeline.mjs';
import { validateVisionTrack } from './vision/contract.mjs';
import { AUDIO_MASTERING_PROFILES, detectAudioStreams, masterPodcastAudio, validateMasteringConfig } from './audio.mjs';
import { JsonStore, publicProject } from './store.mjs';
import { createSonicRoutes } from './sonic/routes.mjs';

const RIGHTS = new Set(['ORIGINAL', 'LICENSED', 'AUTHORIZED', 'PUBLIC_DOMAIN', 'CREATIVE_COMMONS', 'FAIR_USE_REVIEW', 'FAIR_DEALING_REVIEW', 'UNKNOWN', 'RESTRICTED']);
const HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_ORIGINS = new Set(['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:8788', 'http://127.0.0.1:8788']);
const INCOMPLETE_JOB_STATES = new Set(['INGESTED', 'PROBING', 'PREPARING', 'ANALYSING', 'DETECTING_SUBJECTS', 'TRACKING', 'GENERATING_CANDIDATES', 'RENDER_QUEUED', 'RENDERING', 'VALIDATING', 'AUDIO_QUEUED', 'ANALYSING_LOUDNESS', 'MASTERING', 'AUDIO_VALIDATING']);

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

// Remove one render/mastering attempt directory. A failed or cancelled attempt's
// partial output has no export record and belongs to no other job (fresh UUID per
// attempt); cleanup failures are swallowed so the original error is never masked.
async function discardAttempt(dirPath) {
  if (!dirPath) return;
  try { await rm(resolve(dirPath), { recursive: true, force: true }); }
  catch { /* the processing error that triggered cleanup takes priority */ }
}

function mediaContentType(name) {
  return {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg',
    '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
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
  const { errorPath, attemptPath, ...safe } = job;
  return safe;
}

export async function createEngineServer({ dataDir = process.env.DUMB_ENGINE_DATA_DIR ?? join(process.env.HOME ?? process.cwd(), '.dumb', 'intelligent-clipping'), maxUploadBytes = Number(process.env.DUMB_ENGINE_MAX_UPLOAD_BYTES ?? 20 * 1024 ** 3), allowedOrigins = configuredOrigins() } = {}) {
  const root = resolve(dataDir);
  const store = await new JsonStore(root).init();
  const persistedExportIds = new Set((await store.listProjects()).flatMap((project) => project.exports.map((asset) => asset.id)));
  for (const job of await store.listJobs()) {
    if (INCOMPLETE_JOB_STATES.has(job.status)) {
      await store.mutateJob(job.id, (record) => {
        record.status = 'FAILED';
        record.message = 'Interrupted by local engine restart; retry this operation from the project.';
        record.error = 'The local processing worker stopped before this job completed.';
        record.updatedAt = new Date().toISOString();
      });
    }
    if (!job.attemptPath) continue;
    const resolvedAttempt = resolve(job.attemptPath);
    if (persistedExportIds.has(basename(resolvedAttempt))) continue;
    if (!resolvedAttempt.startsWith(root + sep)) continue;
    await discardAttempt(job.attemptPath);
    await store.mutateJob(job.id, (record) => { delete record.attemptPath; }).catch(() => {});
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
      await setProgress(job.id, 'DETECTING_SUBJECTS', 80, 'Automatic detector adapters are unavailable; manual target selection is supported.');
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

  async function runTracking(job, candidateId, region, seedTime, aspect) {
    const controller = new AbortController();
    active.set(job.id, controller);
    try {
      const located = await store.findSource(job.sourceId);
      const candidate = located?.source.candidates.find((item) => item.id === candidateId);
      if (!located || !candidate) fail('Candidate not found', 404);
      await setProgress(job.id, 'TRACKING', 3, 'Matching the operator-selected grayscale template across decoded frames.');
      const track = await trackManualSubject(located.source.filePath, {
        region, seedTime, start: candidate.start, end: candidate.end,
        sourceWidth: located.source.metadata.width, sourceHeight: located.source.metadata.height,
        signal: controller.signal,
        onProgress: ({ progress, message }) => { void setJobProgress(job.id, progress, message); },
      });
      const plan = generateCropPlan(track.keyframes, {
        sourceWidth: located.source.metadata.width, sourceHeight: located.source.metadata.height, aspect, mode: 'single_subject_follow',
      });
      await store.mutateSource(job.sourceId, (source) => {
        const target = source.candidates.find((item) => item.id === candidateId);
        target.track = track;
        target.cropPlan = plan;
        target.aspect = aspect;
        target.trackingConfidence = track.meanConfidence;
        target.cropWarnings = [...track.warnings, ...plan.warnings];
      });
      await setProgress(job.id, 'READY_FOR_REVIEW', 100, `Tracked ${track.keyframes.length} decoded frames; mean template confidence ${Math.round(track.meanConfidence * 100)}%.`);
      await store.mutateJob(job.id, (record) => { record.result = { candidateId, keyframes: track.keyframes.length, meanConfidence: track.meanConfidence }; record.completedAt = new Date().toISOString(); });
    } catch (error) {
      const current = await store.getJob(job.id);
      if (current?.status === 'CANCELLED' || controller.signal.aborted) return;
      await store.mutateJob(job.id, (record) => { record.status = 'FAILED'; record.error = error.message; record.message = 'Tracking failed'; record.updatedAt = new Date().toISOString(); }).catch(() => {});
    } finally { active.delete(job.id); }
  }


  async function runVisionDetection(job) {
    const controller = new AbortController();
    active.set(job.id, controller);
    try {
      const located = await store.findSource(job.sourceId);
      if (!located) fail('Source not found', 404);
      const { source } = located;
      await setProgress(job.id, 'ANALYSING', 5, 'Initializing the automatic people detector (CenterNet person detection).');
      const vision = await detectPeopleInSource({
        sourcePath: source.filePath,
        duration: source.metadata.duration,
        sourceWidth: source.metadata.width,
        sourceHeight: source.metadata.height,
        signal: controller.signal,
        onProgress: ({ stage, progress, message }) => { void setProgress(job.id, stage === 'DETECTING_SUBJECTS' ? 'DETECTING_SUBJECTS' : 'ANALYSING', progress, message); },
      });
      await store.mutateSource(source.id, (record) => {
        record.vision = {
          status: 'COMPLETE',
          frames: vision.frames,
          subjects: vision.subjects,
          model: vision.model,
          sampleFps: vision.sampleFps,
          inputWidth: vision.inputWidth,
          inputHeight: vision.inputHeight,
          warnings: vision.warnings,
          detectedAt: vision.detectedAt,
        };
      });
      await setProgress(job.id, 'GENERATING_CANDIDATES', 96, 'People detection complete; saving detected subjects.');
      await setProgress(job.id, 'READY_FOR_REVIEW', 100, 'Detected ' + vision.subjects.length + ' person(s) across ' + vision.frames.length + ' sampled frames; select a performer to track.');
      await store.mutateJob(job.id, (record) => {
        record.completedAt = new Date().toISOString();
        record.result = { subjectCount: vision.subjects.length, frameCount: vision.frames.length, subjects: vision.subjects.map((subject) => ({ id: subject.id, label: subject.label, meanConfidence: subject.meanConfidence, firstSeen: subject.firstSeen, lastSeen: subject.lastSeen })) };
      });
    } catch (error) {
      const current = await store.getJob(job.id);
      if (current?.status === 'CANCELLED' || controller.signal.aborted) return;
      await store.mutateJob(job.id, (record) => { record.status = 'FAILED'; record.message = 'People detection failed'; record.error = error.message; record.updatedAt = new Date().toISOString(); }).catch(() => {});
    } finally { active.delete(job.id); }
  }

  async function runVisionTracking(job, candidateId, subjectId, aspect) {
    const controller = new AbortController();
    active.set(job.id, controller);
    try {
      const located = await store.findSource(job.sourceId);
      const candidate = located?.source.candidates.find((item) => item.id === candidateId);
      if (!located || !candidate) fail('Candidate not found', 404);
      const vision = located.source.vision;
      const subject = vision?.subjects?.find((item) => item.id === subjectId);
      if (!subject) fail('Run people detection on this source and select a detected performer before automatic tracking.', 409);
      await setProgress(job.id, 'TRACKING', 3, 'Following the selected performer (' + subject.label + ') with body-aware detection and pose tracking.');
      const track = await trackPerformerInWindow({
        sourcePath: located.source.filePath,
        start: candidate.start,
        end: candidate.end,
        sourceWidth: located.source.metadata.width,
        sourceHeight: located.source.metadata.height,
        subject,
        signal: controller.signal,
        onProgress: ({ progress, message }) => { void setJobProgress(job.id, progress, message); },
      });
      const keyframes = validateVisionTrack(track.keyframes, { sourceWidth: located.source.metadata.width, sourceHeight: located.source.metadata.height });
      const plan = generateCropPlan(keyframes, {
        sourceWidth: located.source.metadata.width, sourceHeight: located.source.metadata.height, aspect, mode: 'full_body_fit',
      });
      await store.mutateSource(job.sourceId, (source) => {
        const target = source.candidates.find((item) => item.id === candidateId);
        target.track = { ...track, keyframes };
        target.cropPlan = plan;
        target.aspect = aspect;
        target.trackingConfidence = track.meanConfidence;
        target.cropWarnings = [...track.warnings, ...plan.warnings];
      });
      await setProgress(job.id, 'READY_FOR_REVIEW', 100, 'Followed the selected performer across ' + track.keyframes.length + ' keyframes; mean tracking confidence ' + Math.round(track.meanConfidence * 100) + '%.');
      await store.mutateJob(job.id, (record) => { record.result = { candidateId, subjectId, keyframes: track.keyframes.length, meanConfidence: track.meanConfidence, warnings: track.warnings }; record.completedAt = new Date().toISOString(); });
    } catch (error) {
      const current = await store.getJob(job.id);
      if (current?.status === 'CANCELLED' || controller.signal.aborted) return;
      await store.mutateJob(job.id, (record) => { record.status = 'FAILED'; record.error = error.message; record.message = 'Automatic performer tracking failed'; record.updatedAt = new Date().toISOString(); }).catch(() => {});
    } finally { active.delete(job.id); }
  }

  async function setJobProgress(jobId, progress, message) {
    await store.mutateJob(jobId, (job) => { if (job.status === 'TRACKING' || job.status === 'RENDERING') { job.progress = Math.max(0, Math.min(98, Math.round(progress))); job.message = message; } });
  }

  async function runAudioMastering(job, config) {
    const controller = new AbortController();
    active.set(job.id, controller);
    let attemptDir = null;
    let persisted = false;
    try {
      const located = await store.findSource(job.sourceId);
      if (!located) fail('Source not found', 404);
      const { source, project } = located;
      await setProgress(job.id, 'ANALYSING_LOUDNESS', 5, 'Detecting audio streams with FFprobe.');
      const streams = await detectAudioStreams(source.filePath);
      if (!streams.hasAudio) fail('This source contains no audio stream to master.', 422);
      const outputId = randomUUID();
      const paths = sourcePaths(project.id, source.id, sourceExtension(source.originalFilename));
      attemptDir = join(paths.exports, outputId);
      await store.mutateJob(job.id, (record) => { record.attemptPath = attemptDir; }).catch(() => {});
      const baseName = sanitizeFilename(project.name);
      const masterName = `${baseName}-podcast-master-48k24-${outputId.slice(0, 8)}.wav`;
      const distributionName = `${baseName}-podcast-distribution-192k-${outputId.slice(0, 8)}.mp3`;
      const result = await masterPodcastAudio({
        sourcePath: source.filePath,
        destinationPath: join(paths.exports, outputId, masterName),
        distributionPath: join(paths.exports, outputId, distributionName),
        config, signal: controller.signal,
        onProgress: ({ stage, progress, message }) => {
          const state = stage === 'PROBING' || stage === 'MEASURING' ? 'ANALYSING_LOUDNESS' : stage === 'MASTERING' ? 'MASTERING' : 'AUDIO_VALIDATING';
          void setProgress(job.id, state, progress, message).catch(() => {});
        },
      });
      const exportRecord = {
        id: outputId, kind: 'AUDIO_MASTER', jobId: job.id, sourceId: source.id, projectId: project.id,
        fileName: masterName, filePath: result.master.path,
        distributionFileName: distributionName, distributionFilePath: result.distribution.path,
        status: 'EXPORTED', profile: result.config.profile, targetLufs: result.config.targetLufs,
        truePeakCeiling: result.config.truePeakCeiling, loudnessRange: result.config.loudnessRange,
        duration: result.master.metadata.duration, sizeBytes: result.master.sizeBytes,
        distributionSizeBytes: result.distribution.sizeBytes,
        channels: result.master.metadata.channels, sampleRate: result.master.metadata.sampleRate,
        bitDepth: result.master.metadata.bitDepth,
        loudness: {
          input: { integratedLufs: result.measurement.inputI, truePeakDbtp: result.measurement.inputTp, lra: result.measurement.inputLra, thresholdLufs: result.measurement.inputThresh },
          master: { integratedLufs: result.master.verification.inputI, truePeakDbtp: result.master.verification.inputTp, lra: result.master.verification.inputLra },
          distribution: { integratedLufs: result.distribution.verification.inputI, truePeakDbtp: result.distribution.verification.inputTp, lra: result.distribution.verification.inputLra },
        },
        metadata: result.master.metadata, distributionMetadata: result.distribution.metadata,
        validatedAt: result.completedAt, createdAt: new Date().toISOString(), rightsStatus: project.rights.status,
      };
      await store.mutateProject(project.id, (record) => { record.exports.push(exportRecord); });
      persisted = true;
      await store.mutateSource(source.id, (record) => {
        record.state = 'EXPORTED';
        record.exports ??= [];
        record.exports.push(outputId);
      });
      await setProgress(job.id, 'AUDIO_VALIDATING', 96, 'Master and distribution copy decoded, measured and validated.');
      // Persist the result before the terminal EXPORTED status: a client polling for
      // EXPORTED must never observe the status without its result payload.
      await store.mutateJob(job.id, (record) => {
        record.completedAt = new Date().toISOString();
        record.result = { exportId: outputId, masterUrl: `/api/audio-exports/${outputId}/master`, distributionUrl: `/api/audio-exports/${outputId}/distribution`, integratedLufs: result.master.verification.inputI, truePeakDbtp: result.master.verification.inputTp, loudnessRange: result.master.verification.inputLra, duration: result.master.metadata.duration };
      });
      await setProgress(job.id, 'EXPORTED', 100, `Mastered audio verified at ${result.master.verification.inputI.toFixed(1)} LUFS / ${result.master.verification.inputTp.toFixed(1)} dBTP; export is ready.`);
    } catch (error) {
      const current = await store.getJob(job.id);
      const cancelled = current?.status === 'CANCELLED' || controller.signal.aborted;
      if (!persisted) await discardAttempt(attemptDir);
      if (cancelled) return;
      await store.mutateJob(job.id, (record) => { record.status = 'FAILED'; record.error = error.message; record.message = 'Audio mastering failed'; record.updatedAt = new Date().toISOString(); }).catch(() => {});
      await store.mutateSource(job.sourceId, (source) => { source.state = 'FAILED'; source.failure = error.message; }).catch(() => {});
    } finally { active.delete(job.id); }
  }

  async function runRender(job, candidateId, aspect) {
    const controller = new AbortController();
    active.set(job.id, controller);
    let attemptDir = null;
    let persisted = false;
    try {
      const located = await store.findSource(job.sourceId);
      const candidate = located?.source.candidates.find((item) => item.id === candidateId);
      if (!located || !candidate) fail('Candidate not found', 404);
      await setProgress(job.id, 'RENDERING', 5, 'Encoding the approved clip with FFmpeg.');
      const outputId = randomUUID();
      const paths = sourcePaths(located.project.id, located.source.id, sourceExtension(located.source.originalFilename));
      attemptDir = join(paths.exports, outputId);
      await store.mutateJob(job.id, (record) => { record.attemptPath = attemptDir; }).catch(() => {});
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
      persisted = true;
      await store.mutateSource(located.source.id, (source) => {
        source.state = 'EXPORTED';
        source.exports ??= [];
        source.exports.push(outputId);
      });
      await setProgress(job.id, 'VALIDATING', 96, 'Output decoded and validated; recording verified metadata.');
      // Persist the result before the terminal EXPORTED status: a client polling for
      // EXPORTED must never observe the status without its result payload.
      await store.mutateJob(job.id, (record) => { record.completedAt = new Date().toISOString(); record.result = { exportId: outputId, width: result.metadata.width, height: result.metadata.height, duration: result.metadata.duration }; });
      await setProgress(job.id, 'EXPORTED', 100, 'Output decoded and validated; export is ready.');
    } catch (error) {
      const current = await store.getJob(job.id);
      const cancelled = current?.status === 'CANCELLED' || controller.signal.aborted;
      if (!persisted) await discardAttempt(attemptDir);
      if (cancelled) return;
      await store.mutateJob(job.id, (record) => { record.status = 'FAILED'; record.error = error.message; record.message = 'Render or validation failed'; record.updatedAt = new Date().toISOString(); }).catch(() => {});
    } finally { active.delete(job.id); }
  }

  const handleSonicRoute = createSonicRoutes({
    store, active, json, readJson, fail, ensureUUID, sanitizeFilename,
    createPublicJob, setProgress, discardAttempt, sourcePaths, maxUploadBytes,
  });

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
      if (method === 'POST' && parts[3] === 'detect') {
        const existing = (await store.listJobs({ sourceId })).find((job) => job.kind === 'DETECTION' && ['ANALYSING', 'DETECTING_SUBJECTS'].includes(job.status));
        if (existing) { json(response, 202, { job: createPublicJob(existing) }, headers); return; }
        const job = { id: randomUUID(), kind: 'DETECTION', projectId: located.project.id, sourceId, status: 'ANALYSING', progress: 0, message: 'Automatic people detection queued', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        await store.addJob(job);
        void runVisionDetection(job);
        json(response, 202, { job: createPublicJob(job) }, headers); return;
      }
      if (method === 'POST' && parts[3] === 'master-audio') {
        const body = await readJson(request);
        const sourceMetadata = located.source.metadata;
        const suggestedProfile = sourceMetadata?.channels === 1 ? 'mono' : 'stereo';
        let config;
        try { config = validateMasteringConfig({ ...body, profile: body.profile ?? suggestedProfile }); }
        catch (error) { fail(error.message); }
        const existing = (await store.listJobs({ sourceId })).find((job) => job.kind === 'AUDIO_MASTER' && ['AUDIO_QUEUED', 'ANALYSING_LOUDNESS', 'MASTERING', 'AUDIO_VALIDATING'].includes(job.status));
        if (existing) { json(response, 202, { job: createPublicJob(existing) }, headers); return; }
        const job = { id: randomUUID(), kind: 'AUDIO_MASTER', projectId: located.project.id, sourceId, status: 'AUDIO_QUEUED', progress: 0, message: 'Podcast audio mastering queued', profile: config.profile, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        await store.addJob(job);
        void runAudioMastering(job, config);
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
        await store.mutateSource(source.id, (record) => {
          const current = record.candidates.find((item) => item.id === candidateId);
          if (body.start !== undefined || body.end !== undefined) {
            const start = body.start ?? current.start;
            const end = body.end ?? current.end;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > record.metadata.duration) fail('Clip boundaries must be within the source duration');
            const boundariesChanged = start !== current.start || end !== current.end;
            current.start = start; current.end = end; current.duration = end - start;
            if (boundariesChanged) {
              delete current.track;
              delete current.cropPlan;
              current.trackingConfidence = null;
              current.cropWarnings = [];
            }
          }
          if (body.aspect !== undefined) { normalizeAspect(body.aspect); current.aspect = body.aspect; }
          if (body.notes !== undefined) { if (typeof body.notes !== 'string' || body.notes.length > 2000) fail('Review notes must be at most 2,000 characters'); current.notes = body.notes; }
          if (body.reviewStatus !== undefined) {
            if (!['PENDING', 'APPROVED', 'REJECTED', 'REVISION'].includes(body.reviewStatus)) fail('Review status is not supported');
            current.reviewStatus = body.reviewStatus;
            current.reviewedAt = new Date().toISOString();
          }
          current.rightsStatus = project.rights.status;
        });
        const latest = await findCandidate(store, candidateId);
        json(response, 200, { candidate: latest.candidate }, headers); return;
      }
      if (method === 'POST' && parts[3] === 'track') {
        const body = await readJson(request);
        const aspect = body.aspect ?? candidate.aspect ?? '9:16';
        normalizeAspect(aspect);
        if (body.subjectId !== undefined) {
          if (typeof body.subjectId !== 'string' || !/^P[1-9][0-9]*$/.test(body.subjectId)) fail('subjectId must reference a detected person from automatic people detection');
          const existing = (await store.listJobs({ sourceId: source.id })).find((job) => job.candidateId === candidateId && job.kind === 'TRACKING' && ['DETECTING_SUBJECTS', 'TRACKING'].includes(job.status));
          if (existing) { json(response, 202, { job: createPublicJob(existing) }, headers); return; }
          const job = { id: randomUUID(), kind: 'TRACKING', trackingMode: 'VISION_FOLLOW', projectId: project.id, sourceId: source.id, candidateId, status: 'DETECTING_SUBJECTS', progress: 0, message: 'Automatic performer tracking queued', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
          await store.addJob(job);
          void runVisionTracking(job, candidateId, body.subjectId, aspect);
          json(response, 202, { job: createPublicJob(job) }, headers); return;
        }
        const job = { id: randomUUID(), kind: 'TRACKING', projectId: project.id, sourceId: source.id, candidateId, status: 'DETECTING_SUBJECTS', progress: 0, message: 'Subject tracking queued', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        await store.addJob(job);
        void runTracking(job, candidateId, body.region, body.seedTime ?? candidate.start, aspect);
        json(response, 202, { job }, headers); return;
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
      const exports = projects.flatMap((project) => project.exports.map(({ filePath, distributionFilePath, ...asset }) => ({
        ...asset,
        fileUrl: `/api/exports/${asset.id}/file`,
        projectName: project.name,
        ...(asset.kind === 'AUDIO_MASTER' ? { masterUrl: `/api/audio-exports/${asset.id}/master`, distributionUrl: `/api/audio-exports/${asset.id}/distribution` } : {}),
      })));
      json(response, 200, { exports }, headers); return;
    }
    if (method === 'GET' && parts[0] === 'api' && parts[1] === 'audio-exports' && parts[2] && (parts[3] === 'master' || parts[3] === 'distribution')) {
      const exportId = ensureUUID(parts[2], 'Export ID');
      const asset = (await store.listProjects()).flatMap((project) => project.exports).find((item) => item.id === exportId);
      if (!asset || asset.kind !== 'AUDIO_MASTER') fail('Audio export not found', 404);
      if (parts[3] === 'master') { sendFile(request, response, asset.filePath, asset.fileName, headers); return; }
      sendFile(request, response, asset.distributionFilePath, asset.distributionFileName, headers); return;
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

    if (await handleSonicRoute(request, response, { method, url, parts, headers })) return;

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
