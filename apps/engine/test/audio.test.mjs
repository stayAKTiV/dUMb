import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createEngineServer, listenEngine } from '../src/server.mjs';
import { AUDIO_MASTERING_PROFILES, detectAudioStreams, masterPodcastAudio, measureLoudness, validateMasteringConfig } from '../src/audio.mjs';
import { AudioHardwareAdapter, NullAudioHardwareAdapter, getHardwareAdapter, listHardwareAdapters, registerHardwareAdapter } from '../src/hardware.mjs';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const canRunFfmpeg = ffmpegAvailable && ffprobeAvailable;

function generateAudioFixture(target, { duration = 6, channels = 2, withVideo = false, volume = '-20dB' } = {}) {
  const channelArgs = channels === 2 ? ['-ac', '2'] : [];
  const audioInput = ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${duration}`];
  const args = ['-hide_banner', '-loglevel', 'error', '-y', ...(withVideo ? ['-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=10'] : []), ...audioInput];
  if (withVideo) args.push('-shortest');
  args.push('-af', `volume=${volume}`, ...channelArgs, ...(withVideo ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k'] : ['-c:a', 'pcm_s16le']), target);
  const generated = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, `synthetic audio generation failed: ${generated.stderr}`);
}

test('mastering profiles expose the Build 03 targets', () => {
  assert.equal(AUDIO_MASTERING_PROFILES.stereo.targetLufs, -16);
  assert.equal(AUDIO_MASTERING_PROFILES.mono.targetLufs, -19);
  for (const profile of Object.values(AUDIO_MASTERING_PROFILES)) {
    assert.equal(profile.truePeakCeiling, -1.5);
    assert.equal(profile.loudnessRange, 11);
  }
});

test('mastering config validation clamps nothing and rejects out-of-range values', () => {
  assert.deepEqual(validateMasteringConfig({}), { profile: 'stereo', targetLufs: -16, truePeakCeiling: -1.5, loudnessRange: 11 });
  assert.equal(validateMasteringConfig({ profile: 'mono', loudnessRange: 9 }).loudnessRange, 9);
  assert.throws(() => validateMasteringConfig({ profile: 'surround' }), /Unknown mastering profile/);
  assert.throws(() => validateMasteringConfig({ targetLufs: 5 }), /targetLufs/);
  assert.throws(() => validateMasteringConfig({ truePeakCeiling: 1 }), /truePeakCeiling/);
  assert.throws(() => validateMasteringConfig({ loudnessRange: 0 }), /loudnessRange/);
  assert.throws(() => validateMasteringConfig({ targetLufs: 'loud' }), /targetLufs/);
});

test('audio stream detection reports real FFprobe stream facts', { skip: !canRunFfmpeg, timeout: 60_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-audio-detect-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const stereo = join(workspace, 'stereo.wav');
  generateAudioFixture(stereo, { channels: 2 });
  const detected = await detectAudioStreams(stereo);
  assert.equal(detected.hasAudio, true);
  assert.equal(detected.streamCount, 1);
  assert.equal(detected.primary.codec, 'pcm_s16le');
  assert.equal(detected.primary.channels, 2);
  assert.equal(detected.primary.sampleRate, 48000);
  assert.equal(detected.duration > 5 && detected.duration < 7, true);

  const silent = join(workspace, 'no-audio.mp4');
  const generated = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=10:d=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', silent], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, generated.stderr);
  const none = await detectAudioStreams(silent);
  assert.equal(none.hasAudio, false);
  assert.equal(none.streams.length, 0);
});

test('loudness measurement returns an EBU R128 report for real audio', { skip: !canRunFfmpeg, timeout: 60_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-audio-loudness-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fixture = join(workspace, 'quiet.wav');
  generateAudioFixture(fixture, { volume: '-30dB' });
  const report = await measureLoudness(fixture);
  for (const key of ['inputI', 'inputTp', 'inputLra', 'inputThresh']) {
    assert.equal(typeof report[key], 'number', `${key} must be numeric`);
    assert.equal(Number.isFinite(report[key]), true, `${key} must be finite`);
  }
  assert.equal(report.inputI > -70 && report.inputI < 0, true, `unexpected integrated loudness ${report.inputI}`);
  await assert.rejects(measureLoudness(join(workspace, 'missing.wav')), /failed|could not run|No such/);
});

test('synthetic audio mastering produces validated 48 kHz/24-bit WAV and MP3 with preserved duration', { skip: !canRunFfmpeg, timeout: 120_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-audio-master-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = join(workspace, 'source.mp4');
  generateAudioFixture(source, { withVideo: true, duration: 6, volume: '-30dB' });
  const sourceDigest = createHash('sha256').update(await readFile(source)).digest('hex');

  const result = await masterPodcastAudio({
    sourcePath: source,
    destinationPath: join(workspace, 'master.wav'),
    distributionPath: join(workspace, 'distribution.mp3'),
    config: { profile: 'stereo' },
    onProgress: () => {},
  });

  assert.equal(result.master.metadata.sampleRate, 48000);
  assert.equal(result.master.metadata.bitDepth, 24);
  assert.equal(result.master.metadata.codec, 'pcm_s24le');
  assert.equal(result.distribution.metadata.codec, 'mp3');
  assert.equal(result.distribution.metadata.sampleRate, 48000);
  assert.equal(Math.abs(result.master.metadata.duration - result.source.duration) <= Math.max(0.5, result.source.duration * 0.02), true, 'WAV duration drifted from the source');
  assert.equal(Math.abs(result.distribution.metadata.duration - result.source.duration) <= Math.max(0.5, result.source.duration * 0.02), true, 'MP3 duration drifted from the source');
  assert.equal(Math.abs(result.master.verification.inputI - (-16)) <= 1, true, `master measured ${result.master.verification.inputI} LUFS against -16 LUFS target`);
  assert.equal(result.master.verification.inputTp <= -1.0, true, `master true peak ${result.master.verification.inputTp} dBTP exceeds the -1.5 dBTP ceiling tolerance`);
  assert.equal(Math.abs(result.distribution.verification.inputI - (-16)) <= 1, true, 'MP3 loudness drifted from the target');
  assert.equal(result.measurement.inputI < -20, true, 'a -30 dB source should measure quieter than the target before mastering');

  const sourceDigestAfter = createHash('sha256').update(await readFile(source)).digest('hex');
  assert.equal(sourceDigestAfter, sourceDigest, 'the original recording must never be modified');
  await assert.rejects(
    masterPodcastAudio({ sourcePath: source, destinationPath: source, distributionPath: join(workspace, 'x.mp3'), config: { profile: 'stereo' } }),
    /must not overwrite the source/,
  );
});

test('mastering rejects input without an audio stream and invalid configurations', { skip: !canRunFfmpeg, timeout: 60_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-audio-invalid-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const silent = join(workspace, 'silent.mp4');
  const generated = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=10:d=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', silent], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, generated.stderr);
  await assert.rejects(
    masterPodcastAudio({ sourcePath: silent, destinationPath: join(workspace, 'm.wav'), distributionPath: join(workspace, 'd.mp3'), config: { profile: 'stereo' } }),
    /no audio stream/,
  );
  await assert.rejects(
    masterPodcastAudio({ sourcePath: join(workspace, 'gone.mp4'), destinationPath: join(workspace, 'm.wav'), distributionPath: join(workspace, 'd.mp3'), config: {} }),
    /failed|could not run|No such/,
  );
});

test('hardware adapter interface stays device-agnostic and rejects unimplemented capture', () => {
  assert.throws(() => new AudioHardwareAdapter('x', 'X'), /interface/);
  const adapter = new NullAudioHardwareAdapter();
  assert.equal(adapter.describe().capabilities.capture, false);
  assert.rejects(adapter.listDevices(), /does not implement/);
  assert.rejects(adapter.openCaptureStream('device-1'), /does not implement/);

  class FakeRecorderAdapter extends AudioHardwareAdapter {
    static capabilities = Object.freeze({ capture: true, playback: false, deviceProbe: true });
    async listDevices() { return [{ id: 'mut-1', label: 'Recorder' }]; }
  }
  const fake = registerHardwareAdapter(new FakeRecorderAdapter('fake-recorder', 'Fake recorder'), { isDefault: true });
  assert.equal(getHardwareAdapter('fake-recorder'), fake);
  assert.equal(getHardwareAdapter(), fake);
  assert.equal(listHardwareAdapters().some((entry) => entry.id === 'fake-recorder'), true);
  assert.throws(() => registerHardwareAdapter({ id: 'nope' }), /must extend AudioHardwareAdapter/);
});

test('audio mastering API: jobs, exports, downloads, failure, cancellation and recovery', { skip: !canRunFfmpeg, timeout: 180_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-audio-server-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const dataDir = join(workspace, 'state');
  const { server, store } = await createEngineServer({ dataDir, maxUploadBytes: 50 * 1024 * 1024 });
  const address = await listenEngine(server, '127.0.0.1', 0);
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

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

  const api = async (path, options = {}) => {
    const response = await fetch(`${base}${path}`, options);
    const body = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
    return { response, body };
  };
  const waitForJob = async (jobId, { expectFailure = false } = {}) => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const { body } = await api(`/api/jobs/${jobId}`);
      if (['EXPORTED', 'FAILED', 'CANCELLED'].includes(body.job.status)) {
        if (expectFailure) assert.equal(body.job.status, 'FAILED', body.job.message);
        else {
          assert.notEqual(body.job.status, 'FAILED', body.job.error ?? body.job.message);
          assert.notEqual(body.job.status, 'CANCELLED');
        }
        return body.job;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail('timed out waiting for the mastering job');
  };

  const projectResponse = await api('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Podcast mastering test', profile: 'biography' }) });
  const projectId = projectResponse.body.project.id;

  const withAudio = join(workspace, 'episode.mp4');
  generateAudioFixture(withAudio, { withVideo: true, duration: 6, volume: '-30dB' });
  const ingest = await api(`/api/projects/${projectId}/sources`, { method: 'POST', headers: { 'content-type': 'video/mp4', 'x-file-name': 'episode.mp4' }, body: await readFile(withAudio) });
  assert.equal(ingest.response.status, 201);
  const sourceId = ingest.body.source.id;

  const invalid = await api(`/api/sources/${sourceId}/master-audio`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ targetLufs: 99 }) });
  assert.equal(invalid.response.status, 400);
  assert.match(invalid.body.error, /targetLufs/);

  const started = await api(`/api/sources/${sourceId}/master-audio`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
  assert.equal(started.response.status, 202);
  assert.equal(started.body.job.kind, 'AUDIO_MASTER');
  const job = await waitForJob(started.body.job.id);
  assert.equal(job.status, 'EXPORTED');
  assert.ok(job.result.exportId);
  const exportId = job.result.exportId;
  const masteringMutations = jobMutations.filter((event) => event.id === job.id);
  const masteringResultIndex = masteringMutations.findIndex((event) => event.kind === 'result');
  const masteringExportedIndex = masteringMutations.findIndex((event) => event.kind === 'status' && event.value === 'EXPORTED');
  assert.ok(masteringResultIndex !== -1, 'the mastering result must be persisted');
  assert.ok(masteringExportedIndex !== -1, 'the terminal EXPORTED status must be recorded');
  assert.ok(masteringResultIndex < masteringExportedIndex, 'the result must be persisted before the EXPORTED status is published');

  const projectAfter = await api(`/api/projects/${projectId}`);
  const audioRecord = projectAfter.body.project.exports.find((asset) => asset.kind === 'AUDIO_MASTER');
  assert.ok(audioRecord);
  assert.equal(audioRecord.id, exportId);
  assert.equal(Object.hasOwn(audioRecord, 'filePath'), false, 'private master path must not be exposed');
  assert.equal(Object.hasOwn(audioRecord, 'distributionFilePath'), false, 'private distribution path must not be exposed');
  assert.equal(audioRecord.sampleRate, 48000);
  assert.equal(audioRecord.bitDepth, 24);
  assert.ok(audioRecord.masterUrl && audioRecord.distributionUrl);

  const masterDownload = await fetch(`${base}${audioRecord.masterUrl}`);
  assert.equal(masterDownload.status, 200);
  assert.equal(masterDownload.headers.get('content-type'), 'audio/wav');
  assert.equal((await masterDownload.arrayBuffer()).byteLength > 10_000, true);
  const distributionDownload = await fetch(`${base}${audioRecord.distributionUrl}`);
  assert.equal(distributionDownload.status, 200);
  assert.equal(distributionDownload.headers.get('content-type'), 'audio/mpeg');
  assert.equal((await distributionDownload.arrayBuffer()).byteLength > 1_000, true);

  const missingExport = await api('/api/audio-exports/00000000-0000-4000-8000-000000000000/master');
  assert.equal(missingExport.response.status, 404);

  const duplicate = await api(`/api/sources/${sourceId}/master-audio`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
  assert.equal(duplicate.response.status, 202);
  const reRunJob = await waitForJob(duplicate.body.job.id);
  assert.equal(reRunJob.status, 'EXPORTED');

  const silent = join(workspace, 'silent.mp4');
  const generated = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=10:d=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', silent], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, generated.stderr);
  const silentIngest = await api(`/api/projects/${projectId}/sources`, { method: 'POST', headers: { 'content-type': 'video/mp4', 'x-file-name': 'silent.mp4' }, body: await readFile(silent) });
  const silentSourceId = silentIngest.body.source.id;
  const failedStart = await api(`/api/sources/${silentSourceId}/master-audio`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
  const failedJob = await waitForJob(failedStart.body.job.id, { expectFailure: true });
  assert.match(failedJob.error ?? '', /no audio stream/i);

  const nearSilent = join(workspace, 'near-silent.mp4');
  generateAudioFixture(nearSilent, { withVideo: true, duration: 4, volume: '-120dB' });
  const nearSilentIngest = await api(`/api/projects/${projectId}/sources`, { method: 'POST', headers: { 'content-type': 'video/mp4', 'x-file-name': 'near-silent.mp4' }, body: await readFile(nearSilent) });
  const nearSilentSourceId = nearSilentIngest.body.source.id;
  const exportsBeforeFailure = (await store.getProject(projectId)).exports.length;
  const unusableStart = await api(`/api/sources/${nearSilentSourceId}/master-audio`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
  const unusableJob = await waitForJob(unusableStart.body.job.id, { expectFailure: true });
  assert.match(unusableJob.error ?? '', /unusable|silent/i, 'loudness analysis must reject unusable audio');
  const unusableRecord = await store.getJob(unusableJob.id);
  assert.equal(Object.hasOwn(unusableJob, 'attemptPath'), false, 'the public job payload must not expose the attempt path');
  assert.ok(unusableRecord.attemptPath, 'a failed mastering attempt must record its attempt directory');
  await assert.rejects(stat(unusableRecord.attemptPath), { code: 'ENOENT' }, 'partial mastering output must be cleaned up');
  assert.equal((await store.getProject(projectId)).exports.length, exportsBeforeFailure, 'a failed attempt must not add export records');

  const queuedJob = { id: '00000000-0000-4000-8000-00000000a001', kind: 'AUDIO_MASTER', projectId, sourceId, status: 'MASTERING', progress: 40, message: 'Mastering', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await store.addJob(queuedJob);
  const cancel = await api(`/api/jobs/${queuedJob.id}/cancel`, { method: 'POST' });
  assert.equal(cancel.response.status, 200);
  const cancelled = await store.getJob(queuedJob.id);
  assert.equal(cancelled.status, 'CANCELLED');

  const interruptedJob = { id: '00000000-0000-4000-8000-00000000a002', kind: 'AUDIO_MASTER', projectId, sourceId, status: 'ANALYSING_LOUDNESS', progress: 15, message: 'Measuring loudness', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const orphanAttemptDir = join(dataDir, 'projects', projectId, 'exports', '00000000-0000-4000-8000-00000000a0ff');
  await mkdir(orphanAttemptDir, { recursive: true });
  await writeFile(join(orphanAttemptDir, 'partial-master.wav'), 'partial');
  interruptedJob.attemptPath = orphanAttemptDir;
  await store.addJob(interruptedJob);

  const completedExportDir = join(dataDir, 'projects', projectId, 'exports', exportId);
  assert.ok((await stat(completedExportDir)).isDirectory(), 'the completed export directory must exist before restart');
  const completedExportJob = { id: '00000000-0000-4000-8000-00000000a003', kind: 'AUDIO_MASTER', projectId, sourceId, status: 'MASTERING', progress: 60, message: 'Mastering', attemptPath: completedExportDir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await store.addJob(completedExportJob);

  await new Promise((resolve) => server.close(resolve));
  const recovered = await createEngineServer({ dataDir });
  const cancelledAfterRestart = await recovered.store.getJob(queuedJob.id);
  assert.equal(cancelledAfterRestart.status, 'CANCELLED', 'a cancelled job must stay cancelled after restart');
  const recoveredJob = await recovered.store.getJob(interruptedJob.id);
  assert.equal(recoveredJob.status, 'FAILED', 'an interrupted mastering job must be recovered as failed after restart');
  assert.match(recoveredJob.message ?? '', /restart|retry/i);
  assert.equal(recoveredJob.attemptPath, undefined, 'recovery must clear the cleaned attempt path');
  await assert.rejects(stat(orphanAttemptDir), { code: 'ENOENT' }, 'recovery must remove a partial attempt directory');
  const preservedJob = await recovered.store.getJob(completedExportJob.id);
  assert.equal(preservedJob.status, 'FAILED', 'an interrupted job is recovered as failed regardless of attempt state');
  assert.equal(preservedJob.attemptPath, completedExportDir, 'recovery must retain the attempt path of a persisted export');
  assert.ok((await stat(completedExportDir)).isDirectory(), 'recovery must never delete a completed export directory');
  await new Promise((resolve) => recovered.server.close(resolve));
});
