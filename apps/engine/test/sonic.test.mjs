import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { diagnoseAudio, measureLoudnessReport, probeAudio } from '../src/sonic/analyze.mjs';
import { buildChain, composeFilter } from '../src/sonic/chain.mjs';
import { masterWithSonic } from '../src/sonic/master.mjs';
import { SONIC_PROFILES, validateSonicConfig } from '../src/sonic/profiles.mjs';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const canRunFfmpeg = ffmpegAvailable && ffprobeAvailable;

function generateTone(target, { duration = 6, channels = 2, volume = '-20dB', frequency = 440 } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`,
    '-af', `volume=${volume}`, ...(channels === 2 ? ['-ac', '2'] : []), '-c:a', 'pcm_s16le', target];
  const generated = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, `tone generation failed: ${generated.stderr}`);
}

// Speech-like signal: a 200 Hz tone amplitude-modulated at 4 Hz, plus broadband
// noise, to exercise denoise and voice processing.
function generateNoisyVoice(target, { duration = 6, noise = '-30dB' } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=200:sample_rate=48000:duration=${duration}`,
    '-f', 'lavfi', '-i', `anoisesrc=color=white:sample_rate=48000:duration=${duration}:amplitude=0.05`,
    '-filter_complex', `[0:a]tremolo=f=4:d=0.8[voice];[voice][1:a]amix=inputs=2:normalize=0,volume=${noise}[out]`,
    '-map', '[out]', '-ac', '1', '-c:a', 'pcm_s16le', target];
  const generated = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, `noisy voice generation failed: ${generated.stderr}`);
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

test('SONiC profiles expose the documented targets and validate config', () => {
  assert.equal(SONIC_PROFILES.podcast_stereo.targetLufs, -16);
  assert.equal(SONIC_PROFILES.podcast_mono.targetLufs, -19);
  assert.equal(SONIC_PROFILES.broadcast.targetLufs, -23);
  assert.equal(SONIC_PROFILES.music_streaming.targetLufs, -14);
  const config = validateSonicConfig({});
  assert.equal(config.profile, 'podcast_stereo');
  assert.equal(config.targetLufs, -16);
  assert.equal(config.truePeakCeiling, -1.5);
  assert.throws(() => validateSonicConfig({ profile: 'nope' }), /Unknown SONiC profile/);
  assert.throws(() => validateSonicConfig({ targetLufs: 5 }), /targetLufs/);
  assert.throws(() => validateSonicConfig({ tone: 'dark' }), /tone/);
  assert.throws(() => validateSonicConfig({ noiseReduction: 'extreme' }), /noiseReduction/);
});

test('diagnostic analysis measures a sine tone and reports structured findings', { skip: !canRunFfmpeg, timeout: 120_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-diag-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const tone = join(workspace, 'tone.wav');
  generateTone(tone, { duration: 4, channels: 2, volume: '-4dB' });
  const report = await diagnoseAudio(tone);
  assert.equal(report.metadata.channels, 2);
  assert.equal(report.metadata.sampleRate, 48000);
  assert.equal(report.metadata.codec, 'pcm_s16le');
  assert.equal(report.loudness.integratedLufs > -40 && report.loudness.integratedLufs < 0, true);
  assert.equal(typeof report.stats.crestFactor, 'number');
  assert.equal(typeof report.bandEnergy.mid, 'number');
  assert.equal(report.correlation !== null, true);
  assert.equal(Array.isArray(report.defects), true);
  assert.equal(Array.isArray(report.strengths), true);
  assert.equal(Array.isArray(report.risks), true);
  assert.equal(Array.isArray(report.recommendedChain), true);
  assert.equal(report.recommendedChain.length > 0, true);
  assert.equal(typeof report.classification.domain, 'string');
});

test('diagnostic analysis detects noise on a noisy voice signal', { skip: !canRunFfmpeg, timeout: 120_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-noise-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const noisy = join(workspace, 'noisy.wav');
  generateNoisyVoice(noisy, { duration: 5 });
  const report = await diagnoseAudio(noisy);
  assert.equal(report.metadata.channels, 1);
  assert.equal(typeof report.snrDb, 'number');
  assert.equal(report.snrDb < 40, true, `expected a measurable SNR, got ${report.snrDb}`);
  assert.equal(report.classification.domain, 'podcast');
});

test('chain builder includes restoration only when the diagnosis justifies it', () => {
  const config = validateSonicConfig({ profile: 'podcast_stereo', noiseReduction: 'off' });
  const clean = buildChain(config, { defects: [], correlation: { mean: 0.8 } });
  assert.equal(clean.some((stage) => stage.processor === 'afftdn'), false);
  assert.equal(clean.some((stage) => stage.processor === 'adeclip'), false);
  assert.equal(clean.some((stage) => stage.processor === 'acompressor'), true);
  assert.equal(clean.some((stage) => stage.processor === 'deesser'), true);

  const noisy = buildChain(validateSonicConfig({ profile: 'podcast_stereo', noiseReduction: 'standard' }), {
    defects: ['Signal-to-noise ratio is low (12.0 dB).', 'Signal reaches full scale; clipping is present or likely.'],
    correlation: { mean: 0.8 },
  });
  assert.equal(noisy.some((stage) => stage.processor === 'afftdn'), true);
  assert.equal(noisy.some((stage) => stage.processor === 'adeclip'), true);
  assert.equal(composeFilter(noisy).includes('afftdn'), true);
});

test('SONiC mastering hits the loudness target, preserves duration and leaves the source untouched', { skip: !canRunFfmpeg, timeout: 180_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-master-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = join(workspace, 'source.wav');
  generateTone(source, { duration: 6, channels: 2, volume: '-24dB' });
  const before = await sha256(source);
  const masterPath = join(workspace, 'out', 'master.wav');
  const mp3Path = join(workspace, 'out', 'master.mp3');
  const report = await masterWithSonic({
    sourcePath: source, destinationPath: masterPath, distributionPath: mp3Path,
    config: { profile: 'podcast_stereo', noiseReduction: 'off' },
  });
  assert.equal(await sha256(source), before, 'source recording must be unchanged');
  assert.equal(report.master.metadata.sampleRate, 48000);
  assert.equal(report.master.metadata.bitDepth, 24);
  assert.equal(report.master.metadata.codec, 'pcm_s24le');
  assert.equal(report.distribution.metadata.codec, 'mp3');
  assert.equal(Math.abs(report.master.verification.integratedLufs - (-16)) <= 1, true,
    `master loudness ${report.master.verification.integratedLufs} not within 1 LU of -16`);
  assert.equal(report.master.verification.truePeakDbtp <= -1.5 + 0.5, true,
    `true peak ${report.master.verification.truePeakDbtp} exceeds ceiling`);
  assert.equal(Math.abs(report.master.metadata.duration - 6) < 0.5, true);
  assert.equal(Array.isArray(report.chain), true);
  assert.equal(report.chain.length > 0, true);
  assert.equal(report.chain.every((stage) => stage.processor && stage.reason), true);
  assert.equal(typeof report.diagnosis.classification.domain, 'string');
  const json = JSON.parse(JSON.stringify(report));
  assert.equal(json.config.profile, 'podcast_stereo');
});

test('SONiC mastering refuses to overwrite the source path', { skip: !canRunFfmpeg, timeout: 60_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-guard-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = join(workspace, 'source.wav');
  generateTone(source, { duration: 2 });
  await assert.rejects(
    masterWithSonic({ sourcePath: source, destinationPath: source, config: { profile: 'podcast_stereo' } }),
    /must not overwrite the source/,
  );
});

test('SONiC mastering rejects a source with no audio stream', { skip: !canRunFfmpeg, timeout: 60_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-noaudio-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const videoOnly = join(workspace, 'video.mp4');
  const generated = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=10:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', videoOnly], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, generated.stderr);
  await assert.rejects(probeAudio(videoOnly), /no audio stream/);
});
