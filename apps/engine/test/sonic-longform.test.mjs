import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { masterWithSonic } from '../src/sonic/master.mjs';
import { probeAudio } from '../src/sonic/analyze.mjs';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const canRunFfmpeg = ffmpegAvailable && ffprobeAvailable;

function generateLongForm(target, { duration = 120, frequency = 220, volume = '-22dB' } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', `sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`,
    '-af', `volume=${volume}`, '-ac', '2', '-c:a', 'pcm_s16le', target];
  const generated = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 120_000 });
  assert.equal(generated.status, 0, generated.stderr);
}

function generateVideoWithAudio(target, { duration = 6 } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=black:s=160x90:r=10:d=${duration}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${duration}`,
    '-af', 'volume=-20dB', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-shortest', target];
  const generated = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 120_000 });
  assert.equal(generated.status, 0, generated.stderr);
}

test('long-form recording: 2-minute source masters to target with duration preserved', { skip: !canRunFfmpeg, timeout: 280_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-long-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = join(workspace, 'long.wav');
  generateLongForm(source, { duration: 120 });
  const masterPath = join(workspace, 'out', 'long-master.wav');
  const report = await masterWithSonic({
    sourcePath: source, destinationPath: masterPath,
    config: { profile: 'podcast_stereo', noiseReduction: 'off' },
  });
  assert.equal(Math.abs(report.master.metadata.duration - 120) < 1, true, `duration ${report.master.metadata.duration}`);
  assert.equal(Math.abs(report.master.verification.integratedLufs - (-16)) <= 1, true,
    `loudness ${report.master.verification.integratedLufs}`);
  assert.equal(report.master.verification.truePeakDbtp <= -1.5 + 0.5, true);
  const info = await stat(masterPath);
  assert.equal(info.size > 1_000_000, true, 'long-form master should be a real multi-megabyte file');
});

test('audio/video source: mastered audio duration matches the source audio track (no drift on remux)', { skip: !canRunFfmpeg, timeout: 180_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-av-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = join(workspace, 'clip.mp4');
  generateVideoWithAudio(source, { duration: 6 });
  const sourceAudio = await probeAudio(source);
  const masterPath = join(workspace, 'out', 'clip-master.wav');
  const report = await masterWithSonic({
    sourcePath: source, destinationPath: masterPath,
    config: { profile: 'podcast_stereo', noiseReduction: 'off' },
  });
  const drift = Math.abs(report.master.metadata.duration - sourceAudio.duration);
  assert.equal(drift < 0.1, true, `audio duration drifted by ${drift.toFixed(3)} s`);
  assert.equal(report.master.metadata.channels, sourceAudio.channels);
  assert.equal(report.master.metadata.sampleRate, 48000);
});
