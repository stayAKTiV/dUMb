import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getModelDirectory, MOVENET_MODEL, VISION_TEST_FIXTURE } from '../src/vision/index.mjs';
import { probeMedia } from '../src/media.mjs';
import { createEngineServer, listenEngine } from '../src/server.mjs';

const required = process.env.DUMB_REQUIRE_VISION_MODEL === '1';
const fixture = join(tmpdir(), 'dumb-vision-test-assets', VISION_TEST_FIXTURE.fileName);
let ready = true;
for (const path of [getModelDirectory(), fixture]) {
  try { await access(path); } catch { ready = false; }
}

async function waitForJob(base, jobId) {
  const terminal = new Set(['READY_FOR_REVIEW', 'EXPORTED', 'FAILED', 'CANCELLED']);
  for (let attempt = 0; attempt < 6000; attempt++) {
    const response = await fetch(`${base}/api/jobs/${jobId}`);
    assert.equal(response.status, 200);
    const { job } = await response.json();
    if (terminal.has(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The real-media test job did not reach a terminal state within ten minutes');
}

test('real MoveNet inference tracks people in the Pixabay Content License fixture, plans three aspects, and renders validated FFmpeg outputs', { skip: !required && !ready, timeout: 600_000 }, async (t) => {
  assert.equal(ready, true, 'CI must install and verify the pinned MoveNet model and Pixabay fixture before running this test');
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-vision-render-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fixtureStats = await stat(fixture);
  const metadata = await probeMedia(fixture);
  assert.equal(metadata.width, VISION_TEST_FIXTURE.width);
  assert.equal(metadata.height, VISION_TEST_FIXTURE.height);
  assert.ok(metadata.duration > 4.2);

  const runtime = await createEngineServer({ dataDir: join(workspace, 'state') });
  const address = await listenEngine(runtime.server, '127.0.0.1', 0);
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => new Promise((resolve) => runtime.server.close(resolve)));
  const project = await runtime.store.createProject({ name: 'Vision integration test', profile: 'biography' });
  const sourceId = randomUUID();
  const candidateId = randomUUID();
  await runtime.store.mutateProject(project.id, (record) => record.sources.push({
    id: sourceId, projectId: project.id, originalFilename: VISION_TEST_FIXTURE.fileName, sizeBytes: fixtureStats.size,
    filePath: fixture, posterPath: null, state: 'READY_FOR_REVIEW', metadata,
    analysis: null, candidates: [{ id: candidateId, sourceId, start: 0, end: 4.2, duration: 4.2, profile: project.profile, score: 0.5, scoreBreakdown: {}, signals: [], detectionSignals: {}, reviewStatus: 'PENDING', rightsStatus: 'UNKNOWN', notes: '', trackingConfidence: null, cropWarnings: [] }],
    exports: [], importedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }));

  const startResponse = await fetch(`${base}/api/candidates/${candidateId}/detect`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sampleFps: 1 }),
  });
  assert.equal(startResponse.status, 202);
  const { job: detectionJob } = await startResponse.json();
  const completedDetection = await waitForJob(base, detectionJob.id);
  assert.equal(completedDetection.status, 'READY_FOR_REVIEW', completedDetection.error || completedDetection.message);
  assert.equal(completedDetection.result.modelId, MOVENET_MODEL.name);
  assert.ok(completedDetection.result.trackCount >= 2, 'the detector must find multiple real people');
  assert.ok(completedDetection.result.visibleObservations >= 2);

  const persisted = await runtime.store.findSource(sourceId);
  const detection = persisted.source.candidates[0].subjectDetection;
  assert.equal(detection.modelId, MOVENET_MODEL.name);
  assert.equal(detection.modelVersion, '1');
  assert.equal(detection.modelLicense, MOVENET_MODEL.license);
  assert.equal(detection.coordinateSystem, 'normalized_to_source_frame');
  assert.ok(detection.sampleCount >= 3);
  assert.ok(detection.tracks.length >= 2);
  const selected = detection.tracks.slice().sort((a, b) => b.meanConfidence - a.meanConfidence)[0];
  assert.ok(selected.visibleFrames >= 2, 'the same short-term track should span multiple samples');
  const landmarkObservation = selected.observations.find((item) => item.pose?.landmarks?.length === 17);
  assert.ok(landmarkObservation, 'full-body COCO landmarks must be present');
  assert.ok(landmarkObservation.pose.landmarks.every((point) => point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1));
  assert.ok(landmarkObservation.pose.landmarks.some((point) => point.name === 'left_ankle'));

  const exportIds = [];
  for (const aspect of ['9:16', '1:1', '16:9']) {
    const framingResponse = await fetch(`${base}/api/candidates/${candidateId}/automatic-framing`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trackId: selected.trackId, aspect, mode: 'full_body_follow' }),
    });
    assert.equal(framingResponse.status, 200, (await framingResponse.clone().json()).error);
    const { candidate } = await framingResponse.json();
    assert.equal(candidate.selectedSubjectTrackId, selected.trackId);
    assert.equal(candidate.framingMode, 'full_body_follow');
    assert.ok(candidate.cropPlan.keyframes.length >= 2);
    assert.equal(candidate.cropPlan.source, 'automatic');
    assert.equal(candidate.cropPlan.aspect, aspect);

    const approval = await fetch(`${base}/api/candidates/${candidateId}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewStatus: 'APPROVED' }),
    });
    assert.equal(approval.status, 200);
    const approvedCandidate = (await approval.json()).candidate;
    assert.equal(approvedCandidate.reviewStatus, 'APPROVED');
    assert.equal(approvedCandidate.rightsStatus, 'UNKNOWN', 'technical approval must not change publication-rights status');

    const renderResponse = await fetch(`${base}/api/candidates/${candidateId}/render`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ aspect }),
    });
    assert.equal(renderResponse.status, 202, (await renderResponse.clone().json()).error);
    const { job: renderJob } = await renderResponse.json();
    const completedRender = await waitForJob(base, renderJob.id);
    const [width, height] = { '9:16': [1080, 1920], '1:1': [1080, 1080], '16:9': [1920, 1080] }[aspect];
    assert.equal(completedRender.status, 'EXPORTED');
    assert.equal(completedRender.result.width, width);
    assert.equal(completedRender.result.height, height);
    const projectAfterRender = await runtime.store.getProject(project.id);
    const asset = projectAfterRender.exports.find((item) => item.id === completedRender.result.exportId);
    assert.ok(asset, 'validated outputs must be persisted in the project export list');
    assert.equal(asset.aspect, aspect);
    assert.equal(asset.metadata.hasAudio, metadata.hasAudio);
    assert.ok(asset.sizeBytes > 1000);
    assert.ok(asset.validatedAt);
    const fileResponse = await fetch(`${base}/api/exports/${asset.id}/file`, { headers: { range: 'bytes=0-63' } });
    assert.equal(fileResponse.status, 206);
    assert.equal(fileResponse.headers.get('content-type'), 'video/mp4');
    assert.equal((await fileResponse.arrayBuffer()).byteLength, 64);
    exportIds.push(asset.id);
  }

  assert.equal(exportIds.length, 3);
});
