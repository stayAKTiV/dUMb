import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createEngineServer, listenEngine } from '../src/server.mjs';
import { JsonStore } from '../src/store.mjs';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const requireMediaTools = process.env.DUMB_REQUIRE_MEDIA_TOOLS === '1';

test('real media pipeline: ingest, analyze, track, crop, review, render and validate all aspect ratios', { skip: !requireMediaTools && !(ffmpegAvailable && ffprobeAvailable), timeout: 180_000 }, async (t) => {
  assert.ok(ffmpegAvailable && ffprobeAvailable, 'CI must provision FFmpeg and FFprobe before running the real-media pipeline');
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-engine-test-'));
  const fixture = join(workspace, 'moving-subject.mp4');
  const dataDir = join(workspace, 'state');
  const { server, store } = await createEngineServer({ dataDir, maxUploadBytes: 50 * 1024 * 1024 });
  const address = await listenEngine(server, '127.0.0.1', 0);
  const base = `http://127.0.0.1:${address.port}`;

  const jobMutations = [];
  const originalMutateJob = store.mutateJob.bind(store);
  store.mutateJob = (jobId, mutator) => originalMutateJob(jobId, (job) => {
    const statusBefore = job.status;
    const resultBefore = job.result;
    const outcome = mutator(job);
    if (job.status !== statusBefore) jobMutations.push({ id: jobId, kind: 'status', value: job.status });
    if (job.result !== resultBefore && job.result !== undefined) jobMutations.push({ id: jobId, kind: 'result' });
    return outcome;
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(workspace, { recursive: true, force: true });
  });

  const generated = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=12:d=8',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
    '-vf', "drawbox=x=200:y=70:w=60:h=110:color=white:t=fill,crop=w=320:h=180:x='min(40+20*t, iw-320)':y=0",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', fixture,
  ], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(generated.status, 0, `synthetic source generation failed: ${generated.stderr}`);

  const api = async (path, options = {}) => {
    const response = await fetch(`${base}${path}`, options);
    const body = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
    if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${path}: ${response.status} ${body?.error ?? response.statusText}`);
    return { response, body };
  };
  const waitForJob = async (jobId) => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const { body } = await api(`/api/jobs/${jobId}`);
      if (['READY_FOR_REVIEW', 'EXPORTED', 'FAILED', 'CANCELLED'].includes(body.job.status)) {
        assert.notEqual(body.job.status, 'FAILED', body.job.error ?? body.job.message);
        assert.notEqual(body.job.status, 'CANCELLED');
        return body.job;
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    throw new Error(`Timed out waiting for job ${jobId}`);
  };

  const { body: projectResponse } = await api('/api/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Synthetic tracking fixture', profile: 'boxing' }),
  });
  const projectId = projectResponse.project.id;
  assert.equal(projectResponse.project.profile, 'boxing');

  const sourceBytes = await (await import('node:fs/promises')).readFile(fixture);
  const originalFilename = 'résumé-moving-subject.mp4';
  const { body: sourceResponse } = await api(`/api/projects/${projectId}/sources`, {
    method: 'POST', headers: { 'content-type': 'video/mp4', 'x-file-name': encodeURIComponent(originalFilename) }, body: sourceBytes,
  });
  const source = sourceResponse.source;
  assert.equal(source.originalFilename, originalFilename);
  assert.equal(source.metadata.width, 320);
  assert.equal(source.metadata.height, 180);
  assert.equal(source.metadata.videoCodec, 'h264');
  assert.equal(source.metadata.hasAudio, true);
  assert.equal(source.filePath, undefined, 'internal local paths must not be disclosed by the API');
  assert.ok(source.metadata.duration >= 7.9 && source.metadata.duration <= 8.1);

  const { response: mediaResponse } = await api(source.mediaUrl);
  assert.equal(mediaResponse.headers.get('content-type'), 'video/mp4');
  assert.match(mediaResponse.headers.get('content-disposition'), /^inline; filename=/);
  assert.match(mediaResponse.headers.get('content-disposition'), /filename\*=UTF-8''r%C3%A9sum%C3%A9-moving-subject\.mp4/);
  await mediaResponse.arrayBuffer();

  const { response: rangeResponse } = await api(source.mediaUrl, { headers: { range: 'bytes=0-63', origin: 'http://localhost:5173' } });
  assert.equal(rangeResponse.status, 206);
  assert.equal(rangeResponse.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.equal((await rangeResponse.arrayBuffer()).byteLength, 64);
  const invalidRange = await fetch(`${base}${source.mediaUrl}`, { headers: { range: 'bytes=0-1,4-5', origin: 'http://localhost:5173' } });
  assert.equal(invalidRange.status, 416);
  assert.equal(invalidRange.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.equal(invalidRange.headers.get('content-range'), `bytes */${source.sizeBytes}`);

  const { body: analysisQueued } = await api(`/api/sources/${source.id}/analyze`, { method: 'POST' });
  const analysisJob = await waitForJob(analysisQueued.job.id);
  assert.equal(analysisJob.status, 'READY_FOR_REVIEW');
  let persisted = await store.getProject(projectId);
  let candidate = persisted.sources[0].candidates[0];
  assert.ok(candidate, 'analysis must create a candidate from sampled source signals');
  assert.ok(candidate.scoreBreakdown.subjectActivity >= 0);
  assert.ok(persisted.sources[0].analysis.sampledFrames >= 2);
  assert.ok(persisted.sources[0].analysis.audioSamples >= 2);

  // Shorten the synthetic test segment to keep this end-to-end check quick.
  const candidateId = candidate.id;
  await api(`/api/candidates/${candidateId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ start: 0, end: 2, reviewStatus: 'APPROVED', notes: 'Synthetic moving rectangle test' }),
  });

  const region = { x: 160 / 320, y: 70 / 180, width: 60 / 320, height: 110 / 180 };
  for (const [aspect, width, height] of [['9:16', 1080, 1920], ['1:1', 1080, 1080], ['16:9', 1920, 1080]]) {
    const { body: trackingQueued } = await api(`/api/candidates/${candidateId}/track`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ region, seedTime: 0, aspect }),
    });
    const trackingJob = await waitForJob(trackingQueued.job.id);
    assert.equal(trackingJob.status, 'READY_FOR_REVIEW');
    persisted = await store.getProject(projectId);
    candidate = persisted.sources[0].candidates.find((item) => item.id === candidateId);
    assert.equal(candidate.track.method, 'grayscale_template_match');
    assert.ok(candidate.track.keyframes.length >= 2);
    assert.ok(candidate.cropPlan.keyframes.length >= 2);
    assert.equal(candidate.cropPlan.aspect, aspect);

    const { body: renderQueued } = await api(`/api/candidates/${candidateId}/render`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ aspect }),
    });
    const renderJob = await waitForJob(renderQueued.job.id);
    assert.equal(renderJob.status, 'EXPORTED');
    assert.equal(renderJob.result.width, width);
    assert.equal(renderJob.result.height, height);
  }

  const { body: exportsResponse } = await api('/api/exports');
  assert.deepEqual(exportsResponse.exports.map((asset) => asset.aspect).sort(), ['16:9', '1:1', '9:16']);
  for (const asset of exportsResponse.exports) {
    assert.equal(asset.status, 'EXPORTED');
    assert.ok(asset.validatedAt);
    const { response } = await api(asset.fileUrl, { headers: { range: 'bytes=0-63' } });
    assert.equal(response.status, 206);
    assert.equal((await response.arrayBuffer()).byteLength, 64);
  }

  const { body: masteringQueued } = await api(`/api/sources/${source.id}/master-audio`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const masteringJob = await waitForJob(masteringQueued.job.id);
  assert.equal(masteringJob.status, 'EXPORTED');
  assert.ok(Number.isFinite(masteringJob.result.integratedLufs), 'the mastering job must report the measured integrated loudness');
  assert.ok(Number.isFinite(masteringJob.result.truePeakDbtp), 'the mastering job must report the measured true peak');
  assert.ok(masteringJob.result.truePeakDbtp <= -1, 'the measured true peak must respect the ceiling');
  const { body: masteringExports } = await api('/api/exports');
  const masterAsset = masteringExports.exports.find((asset) => asset.kind === 'AUDIO_MASTER');
  assert.ok(masterAsset, 'the mastered audio must be recorded as an export');
  assert.equal(masterAsset.profile, 'mono');
  assert.equal(masterAsset.loudness.master.integratedLufs, masteringJob.result.integratedLufs);
  for (const url of [masterAsset.masterUrl, masterAsset.distributionUrl]) {
    const { response } = await api(url, { headers: { range: 'bytes=0-63' } });
    assert.equal(response.status, 206);
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  }
  const masteringMutations = jobMutations.filter((event) => event.id === masteringQueued.job.id);
  const masteringResultIndex = masteringMutations.findIndex((event) => event.kind === 'result');
  const masteringExportedIndex = masteringMutations.findIndex((event) => event.kind === 'status' && event.value === 'EXPORTED');
  assert.ok(masteringResultIndex !== -1, 'the mastering result must be persisted');
  assert.ok(masteringExportedIndex !== -1, 'the terminal EXPORTED status must be recorded');
  assert.ok(masteringResultIndex < masteringExportedIndex, 'the result must be persisted before the EXPORTED status is published');

  const sourcePathBefore = (await store.findSource(source.id)).source.filePath;
  await store.mutateSource(source.id, (record) => { record.filePath = join(workspace, 'missing-for-render.mp4'); });
  const { body: failedRenderQueued } = await api(`/api/candidates/${candidateId}/render`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ aspect: '16:9' }),
  });
  await new Promise((resolve) => setTimeout(resolve, 800));
  const failedRender = await store.getJob(failedRenderQueued.job.id);
  assert.equal(failedRender.status, 'FAILED');
  assert.ok(failedRender.attemptPath, 'a failed render must record its attempt directory');
  await assert.rejects(stat(failedRender.attemptPath), { code: 'ENOENT' }, 'partial render output must be cleaned up');
  const failedRenderExports = (await store.getProject(projectId)).exports.filter((asset) => asset.candidateId === candidateId);
  assert.equal(failedRenderExports.length, 3, 'a failed attempt must not add export records');
  await store.mutateSource(source.id, (record) => { record.filePath = sourcePathBefore; });

  const originalFilePath = (await store.findSource(source.id)).source.filePath;
  await store.mutateSource(source.id, (record) => { record.filePath = join(workspace, 'missing-source.mp4'); });
  const missingMedia = await fetch(`${base}${source.mediaUrl}`, { headers: { origin: 'http://localhost:5173' } });
  assert.equal(missingMedia.status, 404);
  assert.equal(missingMedia.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  await store.mutateSource(source.id, (record) => { record.filePath = originalFilePath; });

  const reloaded = await new JsonStore(dataDir).init();
  const reopened = await reloaded.getProject(projectId);
  assert.equal(reopened.sources.length, 1);
  assert.equal(reopened.exports.length, 4, 'source review, clip and audio master export records must persist across service reload');
});
