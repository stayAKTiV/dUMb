import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createEngineServer, listenEngine } from '../src/server.mjs';
import { approveSonicResult, buildProcessingContract, classifySonicJob } from '../src/sonic/director.mjs';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const canRunFfmpeg = ffmpegAvailable && ffprobeAvailable;

function generateWav(target, { duration = 4, frequency = 440, volume = '-20dB', channels = 1 } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', `sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`,
    '-af', `volume=${volume}`, ...(channels === 2 ? ['-ac', '2'] : []), '-c:a', 'pcm_s16le', target];
  const generated = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, generated.stderr);
}

test('director classifies jobs, builds a contract and approves only passing measurements', () => {
  const classification = classifySonicJob({ kind: 'restore', config: { profile: 'podcast_stereo' }, diagnosis: { classification: { domain: 'podcast' } } });
  assert.equal(classification.specialists.includes('restoration'), true);
  assert.equal(classification.specialists.includes('qc'), true);
  const contract = buildProcessingContract({ kind: 'master', config: { profile: 'podcast_stereo' }, diagnosis: { defects: ['x'], risks: [] } });
  assert.equal(contract.targetLufs, -16);
  assert.equal(contract.approvalRequired, true);
  const good = approveSonicResult({ contract, report: { master: { verification: { integratedLufs: -16.2, truePeakDbtp: -1.8 }, metadata: { sampleRate: 48000 } } } });
  assert.equal(good.approved, true);
  const bad = approveSonicResult({ contract, report: { master: { verification: { integratedLufs: -10, truePeakDbtp: -0.1 }, metadata: { sampleRate: 48000 } } } });
  assert.equal(bad.approved, false);
  assert.equal(bad.checks.find((check) => check.name === 'loudnessTarget').passed, false);
});

test('SONiC API: profiles, analyze, master, restore, mix and job lifecycle', { skip: !canRunFfmpeg, timeout: 240_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-api-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const dataDir = join(workspace, 'state');
  const { server } = await createEngineServer({ dataDir, maxUploadBytes: 50 * 1024 * 1024 });
  const address = await listenEngine(server, '127.0.0.1', 0);
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const api = async (path, options = {}) => {
    const response = await fetch(`${base}${path}`, options);
    const body = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
    return { response, body };
  };
  const waitForJob = async (jobId) => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const { body } = await api(`/api/jobs/${jobId}`);
      if (['EXPORTED', 'FAILED', 'CANCELLED'].includes(body.job.status)) {
        assert.notEqual(body.job.status, 'FAILED', body.job.error ?? body.job.message);
        assert.notEqual(body.job.status, 'CANCELLED');
        return body.job;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail('timed out waiting for the SONiC job');
  };

  const profiles = await api('/api/sonic/profiles');
  assert.equal(profiles.response.status, 200);
  assert.equal(profiles.body.profiles.podcast_stereo.targetLufs, -16);
  assert.equal(typeof profiles.body.specialists.mastering.contract, 'string');

  const project = await api('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'SONiC API test', profile: 'biography' }) });
  const projectId = project.body.project.id;

  const wavA = join(workspace, 'a.wav');
  const wavB = join(workspace, 'b.wav');
  generateWav(wavA, { duration: 4, frequency: 220, volume: '-20dB' });
  generateWav(wavB, { duration: 4, frequency: 660, volume: '-20dB' });
  const ingestA = await api(`/api/sonic/sources/upload?projectId=${projectId}`, { method: 'POST', headers: { 'content-type': 'audio/wav', 'x-file-name': 'a.wav' }, body: await readFile(wavA) });
  assert.equal(ingestA.response.status, 201, JSON.stringify(ingestA.body));
  const sourceA = ingestA.body.source.id;
  const ingestB = await api(`/api/sonic/sources/upload?projectId=${projectId}`, { method: 'POST', headers: { 'content-type': 'audio/wav', 'x-file-name': 'b.wav' }, body: await readFile(wavB) });
  assert.equal(ingestB.response.status, 201, JSON.stringify(ingestB.body));
  const sourceB = ingestB.body.source.id;

  const analysis = await api('/api/sonic/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: sourceA }) });
  assert.equal(analysis.response.status, 200);
  assert.equal(analysis.body.report.metadata.sampleRate, 48000);
  assert.equal(Array.isArray(analysis.body.report.defects), true);

  const badProfile = await api('/api/sonic/master', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: sourceA, config: { profile: 'nope' } }) });
  assert.equal(badProfile.response.status, 400);

  const masterStart = await api('/api/sonic/master', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: sourceA, config: { profile: 'podcast_mono', noiseReduction: 'off' } }) });
  assert.equal(masterStart.response.status, 202);
  const masterJob = await waitForJob(masterStart.body.job.id);
  assert.equal(masterJob.status, 'EXPORTED');
  assert.ok(masterJob.result.exportId);
  assert.equal(Math.abs(masterJob.result.integratedLufs - (-19)) <= 1, true, `got ${masterJob.result.integratedLufs}`);
  const download = await fetch(`${base}${masterJob.result.fileUrl}`);
  assert.equal(download.status, 200);
  assert.equal((await download.arrayBuffer()).byteLength > 10_000, true);

  const restoreStart = await api('/api/sonic/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: sourceA, options: { declip: false, declick: false, noiseReduction: 'standard', highpassHz: 80 } }) });
  assert.equal(restoreStart.response.status, 202);
  const restoreJob = await waitForJob(restoreStart.body.job.id);
  assert.equal(restoreJob.status, 'EXPORTED');
  assert.equal(restoreJob.result.report.qc.passed, true);

  const mixStart = await api('/api/sonic/mix', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tracks: [{ sourceId: sourceA, gainDb: 0, pan: -0.3 }, { sourceId: sourceB, gainDb: -2, pan: 0.3 }], config: { profile: 'music_streaming', noiseReduction: 'off' } }) });
  assert.equal(mixStart.response.status, 202);
  const mixJob = await waitForJob(mixStart.body.job.id);
  assert.equal(mixJob.status, 'EXPORTED');
  assert.equal(Math.abs(mixJob.result.integratedLufs - (-14)) <= 1, true, `got ${mixJob.result.integratedLufs}`);

  const missing = await api('/api/sonic/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: '00000000-0000-4000-8000-000000000000' }) });
  assert.equal(missing.response.status, 404);

  // Existing routes still behave.
  const health = await api('/api/health');
  assert.equal(health.response.status, 200);
  const unknown = await api('/api/sonic/nope');
  assert.equal(unknown.response.status, 404);
});
