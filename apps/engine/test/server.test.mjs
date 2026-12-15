import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngineServer, listenEngine } from '../src/server.mjs';

function setOrigins(value) {
  const previous = process.env.DUMB_ENGINE_ALLOWED_ORIGINS;
  if (value === undefined) delete process.env.DUMB_ENGINE_ALLOWED_ORIGINS;
  else process.env.DUMB_ENGINE_ALLOWED_ORIGINS = value;
  return () => {
    if (previous === undefined) delete process.env.DUMB_ENGINE_ALLOWED_ORIGINS;
    else process.env.DUMB_ENGINE_ALLOWED_ORIGINS = previous;
  };
}

test('CORS accepts configured exact origins, answers preflight and rejects lookalikes', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-engine-cors-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const restoreOrigins = setOrigins('https://studio.example, http://localhost:5174');
  let runtime;
  try { runtime = await createEngineServer({ dataDir: join(workspace, 'state') }); }
  finally { restoreOrigins(); }
  const address = await listenEngine(runtime.server, '127.0.0.1', 0);
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => new Promise((resolve) => runtime.server.close(resolve)));

  const preflight = await fetch(`${base}/api/projects`, {
    method: 'OPTIONS',
    headers: { origin: 'https://studio.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://studio.example');
  assert.match(preflight.headers.get('access-control-allow-headers'), /content-type/);

  const lookalike = await fetch(`${base}/api/health`, { headers: { origin: 'https://studio.example.attacker.invalid' } });
  assert.equal(lookalike.status, 403);
});

test('CORS configuration rejects wildcards and origins with paths', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-engine-cors-invalid-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const origin of ['*', 'https://studio.example/app']) {
    const restoreOrigins = setOrigins(origin);
    try {
      await assert.rejects(createEngineServer({ dataDir: join(workspace, origin === '*' ? 'wildcard' : 'path') }), /DUMB_ENGINE_ALLOWED_ORIGINS/);
    } finally { restoreOrigins(); }
  }
});

test('projects expose persisted jobs and boundary edits require a fresh crop plan', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-engine-project-jobs-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const runtime = await createEngineServer({ dataDir: join(workspace, 'state') });
  const address = await listenEngine(runtime.server, '127.0.0.1', 0);
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => new Promise((resolve) => runtime.server.close(resolve)));

  const project = await runtime.store.createProject({ name: 'Job recovery test', profile: 'biography' });
  const sourceId = '47c70a33-7f99-48d4-b5b1-b1a497500001';
  const candidateId = '47c70a33-7f99-48d4-b5b1-b1a497500002';
  await runtime.store.mutateProject(project.id, (record) => record.sources.push({
    id: sourceId, projectId: project.id, originalFilename: 'synthetic.mp4', sizeBytes: 100,
    state: 'READY_FOR_REVIEW', metadata: { duration: 12, width: 320, height: 180 },
    candidates: [{
      id: candidateId, sourceId, start: 1, end: 5, duration: 4, profile: project.profile,
      score: 0.5, scoreBreakdown: {}, signals: [], detectionSignals: {}, reviewStatus: 'APPROVED',
      rightsStatus: 'UNKNOWN', notes: '', trackingConfidence: 1,
      track: { method: 'grayscale_template_match', keyframes: [], meanConfidence: 1, warnings: [] },
      cropPlan: { aspect: '9:16', cropWidth: 101, cropHeight: 180, keyframes: [], warnings: [] },
      subjectDetection: {
        modelId: 'MoveNet.MultiPose.Lightning', modelVersion: '1', modelLicense: 'Apache-2.0', sampleFps: 1,
        sampleCount: 2, coordinateSystem: 'normalized_to_source_frame', generatedAt: new Date().toISOString(), warnings: [],
        tracks: [{ trackId: 'person-1', subjectClass: 'person', state: 'visible', identityUncertain: false, visibleFrames: 2, meanConfidence: 0.9, warnings: [], observations: [
          { timestamp: 1, trackId: 'person-1', subjectClass: 'person', boundingBox: { x: 0.2, y: 0.15, width: 0.12, height: 0.55 }, confidence: 0.9, visibility: 'partial', source: 'automatic', pose: { landmarks: [] } },
          { timestamp: 2, trackId: 'person-1', subjectClass: 'person', boundingBox: { x: 0.3, y: 0.15, width: 0.12, height: 0.55 }, confidence: 0.9, visibility: 'partial', source: 'automatic', pose: { landmarks: [] } },
        ] }],
      },
      cropWarnings: [],
    }],
  }));
  await runtime.store.addJob({
    id: '47c70a33-7f99-48d4-b5b1-b1a497500003', kind: 'ANALYSIS', projectId: project.id, sourceId,
    status: 'ANALYSING', progress: 42, message: 'Resumed from persisted state', errorPath: '/private/temp/error.log',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });

  const jobsResponse = await fetch(`${base}/api/projects/${project.id}/jobs`);
  assert.equal(jobsResponse.status, 200);
  const jobs = (await jobsResponse.json()).jobs;
  assert.equal(jobs[0].status, 'ANALYSING');
  assert.equal(jobs[0].progress, 42);
  assert.equal(jobs[0].errorPath, undefined, 'private error paths must not be exposed');

  const invalidDetection = await fetch(`${base}/api/candidates/${candidateId}/detect`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sampleFps: 3 }),
  });
  assert.equal(invalidDetection.status, 400);

  const aspectResponse = await fetch(`${base}/api/candidates/${candidateId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ aspect: '1:1' }),
  });
  assert.equal(aspectResponse.status, 200);
  const aspectUpdated = (await aspectResponse.json()).candidate;
  assert.equal(aspectUpdated.cropPlan, undefined);
  assert.ok(aspectUpdated.subjectDetection, 'changing aspect keeps reusable detection observations');
  assert.ok(aspectUpdated.track, 'changing aspect does not discard the manual tracking fallback');

  const framingResponse = await fetch(`${base}/api/candidates/${candidateId}/automatic-framing`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trackId: 'person-1', mode: 'performer_follow', aspect: '1:1' }),
  });
  assert.equal(framingResponse.status, 200);
  const framed = (await framingResponse.json()).candidate;
  assert.equal(framed.selectedSubjectTrackId, 'person-1');
  assert.equal(framed.framingMode, 'performer_follow');
  assert.equal(framed.cropPlan.source, 'automatic');
  assert.equal(framed.cropPlan.aspect, '1:1');
  assert.equal(framed.cropPlan.keyframes.length, 2);

  const patchResponse = await fetch(`${base}/api/candidates/${candidateId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ start: 2, end: 6 }),
  });
  assert.equal(patchResponse.status, 200);
  const updated = (await patchResponse.json()).candidate;
  assert.equal(updated.subjectDetection, undefined);
  assert.equal(updated.selectedSubjectTrackId, undefined);
  assert.equal(updated.track, undefined);
  assert.equal(updated.cropPlan, undefined);
  assert.equal(updated.trackingConfidence, null);
  assert.deepEqual(updated.cropWarnings, []);
  assert.equal(updated.reviewStatus, 'PENDING', 'changing clip boundaries requires a new operator review');
  const reapproved = await fetch(`${base}/api/candidates/${candidateId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewStatus: 'APPROVED' }),
  });
  assert.equal(reapproved.status, 200);

  const renderResponse = await fetch(`${base}/api/candidates/${candidateId}/render`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ aspect: '9:16' }),
  });
  assert.equal(renderResponse.status, 400);
  assert.match((await renderResponse.json()).error, /Track a selected subject/);

  await new Promise((resolve) => runtime.server.close(resolve));
  const restarted = await createEngineServer({ dataDir: join(workspace, 'state') });
  const restartedAddress = await listenEngine(restarted.server, '127.0.0.1', 0);
  t.after(() => new Promise((resolve) => restarted.server.close(resolve)));
  const recoveredJobs = await fetch(`http://127.0.0.1:${restartedAddress.port}/api/projects/${project.id}/jobs`);
  const [recoveredJob] = (await recoveredJobs.json()).jobs;
  assert.equal(recoveredJob.status, 'FAILED');
  assert.match(recoveredJob.message, /Interrupted by local engine restart/);
  assert.match(recoveredJob.error, /worker stopped/);
});

test('boundary edits cancel in-flight detection and tracking without persisting stale results', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-engine-stale-vision-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  let beginDetection;
  let finishDetection;
  let beginTracking;
  let finishTracking;
  const detectionStarted = new Promise((resolve) => { beginDetection = resolve; });
  const detectionGate = new Promise((resolve) => { finishDetection = resolve; });
  const trackingStarted = new Promise((resolve) => { beginTracking = resolve; });
  const trackingGate = new Promise((resolve) => { finishTracking = resolve; });
  const runtime = await createEngineServer({
    dataDir: join(workspace, 'state'),
    vision: {
      detectVideoSubjects: async () => {
        beginDetection();
        await detectionGate;
        return { modelId: 'test-only', modelVersion: '1', modelLicense: 'test', sampleCount: 2, tracks: [], warnings: [], generatedAt: new Date().toISOString() };
      },
      trackManualSubject: async () => {
        beginTracking();
        await trackingGate;
        return {
          method: 'test-only', meanConfidence: 0.9, warnings: [], keyframes: [
            { time: 2, x: 40, y: 20, width: 30, height: 120, confidence: 0.9 },
            { time: 3, x: 45, y: 20, width: 30, height: 120, confidence: 0.9 },
          ],
        };
      },
    },
  });
  const address = await listenEngine(runtime.server, '127.0.0.1', 0);
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => new Promise((resolve) => runtime.server.close(resolve)));
  const project = await runtime.store.createProject({ name: 'Stale result protection', profile: 'biography' });
  const sourceId = randomUUID();
  const candidateId = randomUUID();
  await runtime.store.mutateProject(project.id, (record) => record.sources.push({
    id: sourceId, projectId: project.id, originalFilename: 'local-test.mp4', sizeBytes: 128,
    filePath: '/tmp/not-read-by-injected-adapters.mp4', state: 'READY_FOR_REVIEW',
    metadata: { duration: 10, width: 320, height: 180 }, analysis: null,
    candidates: [{
      id: candidateId, sourceId, start: 1, end: 5, duration: 4, profile: project.profile,
      score: 0.5, scoreBreakdown: {}, signals: [], detectionSignals: {}, reviewStatus: 'APPROVED',
      rightsStatus: 'UNKNOWN', notes: '', aspect: '9:16', trackingConfidence: null, cropWarnings: [],
    }],
    exports: [], importedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }));

  const detectResponse = await fetch(`${base}/api/candidates/${candidateId}/detect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(detectResponse.status, 202);
  const detectionJobId = (await detectResponse.json()).job.id;
  await detectionStarted;
  const changeAfterDetection = await fetch(`${base}/api/candidates/${candidateId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ start: 2, end: 6 }) });
  assert.equal(changeAfterDetection.status, 200);
  assert.equal((await changeAfterDetection.json()).candidate.reviewStatus, 'PENDING');
  finishDetection();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((await runtime.store.getJob(detectionJobId)).status, 'CANCELLED');
  let persisted = await runtime.store.findSource(sourceId);
  assert.equal(persisted.source.candidates[0].subjectDetection, undefined);

  const trackingResponse = await fetch(`${base}/api/candidates/${candidateId}/track`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ region: { x: 0.2, y: 0.1, width: 0.1, height: 0.6 }, seedTime: 2, aspect: '9:16' }),
  });
  assert.equal(trackingResponse.status, 202);
  const trackingJobId = (await trackingResponse.json()).job.id;
  await trackingStarted;
  const changeDuringTracking = await fetch(`${base}/api/candidates/${candidateId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ start: 3, end: 7 }) });
  assert.equal(changeDuringTracking.status, 200);
  finishTracking();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((await runtime.store.getJob(trackingJobId)).status, 'CANCELLED');
  persisted = await runtime.store.findSource(sourceId);
  assert.equal(persisted.source.candidates[0].track, undefined);
  assert.equal(persisted.source.candidates[0].cropPlan, undefined);
});
