import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildMixGraph, mixTracks, validateTracks } from '../src/sonic/mix.mjs';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const canRunFfmpeg = ffmpegAvailable && ffprobeAvailable;

function generateTone(target, { duration = 4, frequency = 440, volume = '-20dB', channels = 1 } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', `sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`,
    '-af', `volume=${volume}`, ...(channels === 2 ? ['-ac', '2'] : []), '-c:a', 'pcm_s16le', target];
  const generated = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, `tone generation failed: ${generated.stderr}`);
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

test('track validation rejects empty, oversized and out-of-range mixes', () => {
  assert.throws(() => validateTracks([]), /At least one track/);
  assert.throws(() => validateTracks([{ path: '' }]), /missing a file path/);
  assert.throws(() => validateTracks([{ path: 'a.wav', gainDb: 100 }]), /gainDb/);
  assert.throws(() => validateTracks([{ path: 'a.wav', pan: 2 }]), /pan/);
  const ok = validateTracks([{ path: 'a.wav' }, { path: 'b.wav', gainDb: -3, pan: -0.5 }]);
  assert.equal(ok.length, 2);
  assert.equal(ok[0].gainDb, 0);
  assert.equal(ok[0].pan, 0);
  assert.equal(ok[1].pan, -0.5);
});

test('mix graph normalizes each input to stereo, applies gain and pan, and sums without averaging', () => {
  const graph = buildMixGraph([
    { path: '/tmp/a.wav', gainDb: 0, pan: 0 },
    { path: '/tmp/b.wav', gainDb: -6, pan: 1 },
  ]);
  assert.equal(graph.filterComplex.includes('aformat=channel_layouts=stereo'), true);
  assert.equal(graph.filterComplex.includes('volume=0.5012'), true);
  assert.equal(graph.filterComplex.includes('pan=stereo'), true);
  assert.equal(graph.filterComplex.includes('amix=inputs=2:normalize=0'), true);
  assert.equal(graph.outputLabel, '[mix]');
});

test('multitrack mix sums tracks, masters the bus and preserves every source', { skip: !canRunFfmpeg, timeout: 240_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-mix-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const trackA = join(workspace, 'a.wav');
  const trackB = join(workspace, 'b.wav');
  generateTone(trackA, { duration: 4, frequency: 220, volume: '-18dB' });
  generateTone(trackB, { duration: 4, frequency: 660, volume: '-18dB' });
  const hashA = await sha256(trackA);
  const hashB = await sha256(trackB);
  const output = join(workspace, 'out', 'mix-master.wav');
  const report = await mixTracks({
    tracks: [{ path: trackA, gainDb: 0, pan: -0.3 }, { path: trackB, gainDb: -2, pan: 0.3 }],
    destinationPath: output,
    config: { profile: 'music_streaming', noiseReduction: 'off' },
  });
  assert.equal(await sha256(trackA), hashA, 'track A must be unchanged');
  assert.equal(await sha256(trackB), hashB, 'track B must be unchanged');
  assert.equal(report.tracks.length, 2);
  assert.equal(report.master.master.metadata.channels, 2);
  assert.equal(report.master.master.metadata.sampleRate, 48000);
  assert.equal(Math.abs(report.master.master.verification.integratedLufs - (-14)) <= 1, true,
    `mix master loudness ${report.master.master.verification.integratedLufs} not within 1 LU of -14`);
  assert.equal(report.master.master.verification.truePeakDbtp <= -1.0 + 0.5, true);
  assert.equal(Math.abs(report.master.master.metadata.duration - 4) < 0.5, true);
});

test('mix refuses to overwrite a source track', { skip: !canRunFfmpeg, timeout: 60_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-mix-guard-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const trackA = join(workspace, 'a.wav');
  generateTone(trackA, { duration: 2 });
  await assert.rejects(
    mixTracks({ tracks: [{ path: trackA }], destinationPath: trackA, config: { profile: 'music_streaming' } }),
    /must not overwrite a source track/,
  );
});
