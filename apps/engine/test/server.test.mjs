import test from 'node:test';
import assert from 'node:assert/strict';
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

  const patchResponse = await fetch(`${base}/api/candidates/${candidateId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ start: 2, end: 6 }),
  });
  assert.equal(patchResponse.status, 200);
  const updated = (await patchResponse.json()).candidate;
  assert.equal(updated.track, undefined);
  assert.equal(updated.cropPlan, undefined);
  assert.equal(updated.trackingConfidence, null);
  assert.deepEqual(updated.cropWarnings, []);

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
