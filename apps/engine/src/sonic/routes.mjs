// SONiC API routes (Phase 6, additive).
// Mounted from server.mjs before the 404 fallback. Reuses the existing job
// store, job states, export records and file delivery — no existing route is
// modified. All routes are loopback-only because the server is.

import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { diagnoseAudio, probeAudio } from './analyze.mjs';
import { masterWithSonic } from './master.mjs';
import { restoreAudio } from './restore.mjs';
import { mixTracks } from './mix.mjs';
import { SONIC_PROFILES, GENRE_PROFILES, DELIVERY_PROFILES, validateSonicConfig, validateDeliveryProfile } from './profiles.mjs';
import { computeRMQI } from './rmqi.mjs';
import { SONIC_SPECIALISTS, buildProcessingContract, approveSonicResult } from './director.mjs';

const ACTIVE_STATES = ['AUDIO_QUEUED', 'ANALYSING_LOUDNESS', 'MASTERING', 'AUDIO_VALIDATING'];

// Factory: receives the server's private helpers so nothing is duplicated.
export function createSonicRoutes({
  store, active, json, readJson, fail, ensureUUID, sanitizeFilename,
  createPublicJob, setProgress, discardAttempt, sourcePaths, maxUploadBytes = 20 * 1024 ** 3,
}) {
  async function runSonicJob(job, runner) {
    const controller = new AbortController();
    active.set(job.id, controller);
    let attemptDir = null;
    let persisted = false;
    try {
      const located = await store.findSource(job.sourceId);
      if (!located) fail('Source not found', 404);
      const { source, project } = located;
      const outputId = randomUUID();
      const paths = sourcePaths(project.id, source.id, '');
      attemptDir = join(paths.exports, outputId);
      await store.mutateJob(job.id, (record) => { record.attemptPath = attemptDir; }).catch(() => {});
      const baseName = sanitizeFilename(project.name);
      const result = await runner({
        source, project, outputId, attemptDir, baseName, signal: controller.signal,
        onProgress: ({ stage, progress, message }) => {
          const state = stage === 'DIAGNOSING' || stage === 'PROBING' || stage === 'MEASURING' || stage === 'PLANNING'
            ? 'ANALYSING_LOUDNESS'
            : stage === 'MASTERING' || stage === 'MIXING' || stage === 'RESTORING' ? 'MASTERING' : 'AUDIO_VALIDATING';
          void setProgress(job.id, state, progress, message).catch(() => {});
        },
      });
      const exportRecord = {
        id: outputId, kind: job.kind, jobId: job.id, sourceId: source.id, projectId: project.id,
        fileName: result.fileName, filePath: result.filePath, status: 'EXPORTED',
        profile: result.profile ?? null, duration: result.duration ?? null,
        sizeBytes: result.sizeBytes ?? null, metadata: result.metadata ?? null,
        report: result.report ?? null, validatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(), rightsStatus: project.rights.status,
      };
      await store.mutateProject(project.id, (record) => { record.exports.push(exportRecord); });
      persisted = true;
      await store.mutateSource(source.id, (record) => {
        record.state = 'EXPORTED';
        record.exports ??= [];
        record.exports.push(outputId);
      });
      await setProgress(job.id, 'AUDIO_VALIDATING', 96, 'SONiC output decoded, measured and validated.');
      await store.mutateJob(job.id, (record) => {
        record.completedAt = new Date().toISOString();
        record.result = {
          exportId: outputId, fileUrl: `/api/exports/${outputId}/file`,
          integratedLufs: result.integratedLufs ?? null, truePeakDbtp: result.truePeakDbtp ?? null,
          duration: result.duration ?? null, report: result.report ?? null,
        };
      });
      await setProgress(job.id, 'EXPORTED', 100, result.message ?? 'SONiC export is ready.');
    } catch (error) {
      const current = await store.getJob(job.id);
      const cancelled = current?.status === 'CANCELLED' || controller.signal.aborted;
      if (!persisted) await discardAttempt(attemptDir);
      if (cancelled) return;
      await store.mutateJob(job.id, (record) => {
        record.status = 'FAILED'; record.error = error.message;
        record.message = 'SONiC processing failed'; record.updatedAt = new Date().toISOString();
      }).catch(() => {});
    } finally { active.delete(job.id); }
  }

  async function startJob({ kind, projectId, sourceId, config, message }) {
    const existing = (await store.listJobs({ sourceId })).find((job) => job.kind === kind && ACTIVE_STATES.includes(job.status));
    if (existing) return existing;
    const job = {
      id: randomUUID(), kind, projectId, sourceId, status: 'AUDIO_QUEUED', progress: 0,
      message, config, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    await store.addJob(job);
    return job;
  }

  // Returns true when the request was handled.
  return async function handleSonicRoute(request, response, { method, url, parts, headers }) {
    if (parts[0] !== 'api' || parts[1] !== 'sonic') return false;

    if (method === 'GET' && parts.length === 3 && parts[2] === 'profiles') {
      json(response, 200, {
        profiles: SONIC_PROFILES,
        genreProfiles: GENRE_PROFILES,
        deliveryProfiles: DELIVERY_PROFILES,
        specialists: SONIC_SPECIALISTS,
      }, headers);
      return true;
    }

    // Standalone RMQI scoring — synchronous, read-only.
    if (method === 'POST' && parts.length === 3 && parts[2] === 'rmqi') {
      const body = await readJson(request);
      const sourceId = ensureUUID(body.sourceId, 'Source ID');
      const located = await store.findSource(sourceId);
      if (!located) fail('Source not found', 404);
      const analysis = await diagnoseAudio(located.source.filePath);
      const rmqi = computeRMQI(analysis);
      json(response, 200, { sourceId, analysis, rmqi }, headers);
      return true;
    }

    // Audio-only ingestion. The existing /api/projects/:id/sources route requires
    // a video stream (probeMedia), so SONiC adds its own audio upload that
    // validates with probeAudio and stores the source in the same project shape.
    if (method === 'POST' && parts.length === 4 && parts[2] === 'sources' && parts[3] === 'upload') {
      const projectId = ensureUUID(url.searchParams.get('projectId'), 'Project ID');
      const project = await store.getProject(projectId);
      if (!project) fail('Project not found', 404);
      let requestedName = request.headers['x-file-name'] ?? 'untitled-audio.wav';
      try { requestedName = decodeURIComponent(requestedName); } catch { /* sanitize below */ }
      const originalFilename = sanitizeFilename(requestedName);
      const sourceId = randomUUID();
      const paths = sourcePaths(projectId, sourceId, extname(originalFilename));
      await mkdir(dirname(paths.source), { recursive: true, mode: 0o700 });
      let bytes = 0;
      const limiter = new Transform({ transform(chunk, encoding, callback) {
        bytes += chunk.length;
        callback(bytes > maxUploadBytes ? Object.assign(new Error('Audio file exceeds the configured upload limit'), { statusCode: 413 }) : null, chunk);
      } });
      try {
        await pipeline(request, limiter, createWriteStream(paths.source, { flags: 'wx', mode: 0o600 }));
        if (bytes < 64) fail('The selected audio file is empty or too small to be valid', 415);
        const metadata = await probeAudio(paths.source);
        const source = {
          id: sourceId, projectId, originalFilename, sizeBytes: bytes, extension: extname(originalFilename),
          filePath: paths.source, posterPath: null, metadata, state: 'INGESTED',
          importedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          rightsStatus: project.rights.status, analysis: null, candidates: [], exports: [],
        };
        await store.mutateProject(projectId, (record) => record.sources.push(source));
        json(response, 201, { source: { ...source, filePath: undefined, posterPath: undefined, hasMediaFile: true, mediaUrl: `/api/sources/${sourceId}/file` } }, headers);
        return true;
      } catch (error) {
        await rm(paths.source, { force: true }).catch(() => {});
        throw error;
      }
    }

    // Synchronous read-only diagnosis. No job, no writes.
    if (method === 'POST' && parts.length === 3 && parts[2] === 'analyze') {
      const body = await readJson(request);
      const sourceId = ensureUUID(body.sourceId, 'Source ID');
      const located = await store.findSource(sourceId);
      if (!located) fail('Source not found', 404);
      const report = await diagnoseAudio(located.source.filePath);
      json(response, 200, { report }, headers);
      return true;
    }

    if (method === 'POST' && parts.length === 3 && parts[2] === 'master') {
      const body = await readJson(request);
      const sourceId = ensureUUID(body.sourceId, 'Source ID');
      const located = await store.findSource(sourceId);
      if (!located) fail('Source not found', 404);
      let config;
      try {
        // Support both legacy profile and delivery profile
        if (body.delivery) {
          const delivery = validateDeliveryProfile(body);
          config = { ...body, delivery: delivery.profile };
          validateSonicConfig(config); // Validate the base profile too
        } else {
          config = validateSonicConfig(body.config ?? body);
        }
      } catch (error) { fail(error.message); }
      const job = await startJob({
        kind: 'SONIC_MASTER', projectId: located.project.id, sourceId, config,
        message: 'SONiC mastering queued',
      });
      if (job.status === 'AUDIO_QUEUED' && !active.has(job.id)) {
        void runSonicJob(job, async ({ source, outputId, attemptDir, baseName, signal, onProgress }) => {
          const masterName = `${baseName}-sonic-master-48k24-${outputId.slice(0, 8)}.wav`;
          const mp3Name = `${baseName}-sonic-distribution-192k-${outputId.slice(0, 8)}.mp3`;
          const report = await masterWithSonic({
            sourcePath: source.filePath,
            destinationPath: join(attemptDir, masterName),
            distributionPath: join(attemptDir, mp3Name),
            config, signal, onProgress,
          });
          const approval = approveSonicResult({ contract: buildProcessingContract({ kind: 'master', config, diagnosis: report.diagnosis }), report });
          if (!approval.approved) throw new Error(`Director rejected the master: ${approval.checks.filter((c) => !c.passed).map((c) => c.detail).join('; ')}`);
          return {
            fileName: masterName, filePath: report.master.path, profile: report.config.profile,
            duration: report.master.metadata.duration, sizeBytes: report.master.sizeBytes,
            metadata: report.master.metadata, report: { ...report, approval },
            integratedLufs: report.master.verification.integratedLufs,
            truePeakDbtp: report.master.verification.truePeakDbtp,
            message: `SONiC master verified at ${report.master.verification.integratedLufs.toFixed(1)} LUFS / ${report.master.verification.truePeakDbtp.toFixed(1)} dBTP.`,
          };
        });
      }
      json(response, 202, { job: createPublicJob(job) }, headers);
      return true;
    }

    if (method === 'POST' && parts.length === 3 && parts[2] === 'restore') {
      const body = await readJson(request);
      const sourceId = ensureUUID(body.sourceId, 'Source ID');
      const located = await store.findSource(sourceId);
      if (!located) fail('Source not found', 404);
      const options = body.options ?? {};
      const job = await startJob({
        kind: 'SONIC_RESTORE', projectId: located.project.id, sourceId, config: options,
        message: 'SONiC restoration queued',
      });
      if (job.status === 'AUDIO_QUEUED' && !active.has(job.id)) {
        void runSonicJob(job, async ({ source, outputId, attemptDir, baseName, signal, onProgress }) => {
          const fileName = `${baseName}-sonic-restored-48k24-${outputId.slice(0, 8)}.wav`;
          const report = await restoreAudio({
            sourcePath: source.filePath, destinationPath: join(attemptDir, fileName),
            options, signal, onProgress,
          });
          return {
            fileName, filePath: report.output.path, duration: null, sizeBytes: report.output.sizeBytes,
            report, integratedLufs: report.after.loudness.integratedLufs,
            truePeakDbtp: report.after.loudness.truePeakDbtp,
            message: 'SONiC restoration passed quality control.',
          };
        });
      }
      json(response, 202, { job: createPublicJob(job) }, headers);
      return true;
    }

    if (method === 'POST' && parts.length === 3 && parts[2] === 'mix') {
      const body = await readJson(request);
      if (!Array.isArray(body.tracks) || body.tracks.length === 0) fail('tracks must be a non-empty array of { sourceId, gainDb?, pan? }');
      const resolved = [];
      let projectId = null;
      for (const track of body.tracks) {
        const sourceId = ensureUUID(track.sourceId, 'Track source ID');
        const located = await store.findSource(sourceId);
        if (!located) fail(`Track source ${sourceId} not found`, 404);
        projectId ??= located.project.id;
        resolved.push({ path: located.source.filePath, gainDb: track.gainDb, pan: track.pan });
      }
      let config;
      try { config = validateSonicConfig(body.config ?? {}); } catch (error) { fail(error.message); }
      const job = await startJob({
        kind: 'SONIC_MIX', projectId, sourceId: body.tracks[0].sourceId, config,
        message: 'SONiC multitrack mix queued',
      });
      if (job.status === 'AUDIO_QUEUED' && !active.has(job.id)) {
        void runSonicJob(job, async ({ outputId, attemptDir, baseName, signal, onProgress }) => {
          const fileName = `${baseName}-sonic-mix-48k24-${outputId.slice(0, 8)}.wav`;
          const report = await mixTracks({
            tracks: resolved, destinationPath: join(attemptDir, fileName),
            mixPath: join(attemptDir, `${baseName}-sonic-mixbus-${outputId.slice(0, 8)}.wav`),
            config, signal, onProgress,
          });
          return {
            fileName, filePath: report.master.master.path, profile: report.master.config.profile,
            duration: report.master.master.metadata.duration, sizeBytes: report.master.master.sizeBytes,
            metadata: report.master.master.metadata, report,
            integratedLufs: report.master.master.verification.integratedLufs,
            truePeakDbtp: report.master.master.verification.truePeakDbtp,
            message: 'SONiC multitrack mix mastered and verified.',
          };
        });
      }
      json(response, 202, { job: createPublicJob(job) }, headers);
      return true;
    }

    return false;
  };
}
