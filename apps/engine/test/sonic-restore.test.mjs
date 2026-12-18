import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildRestorationChain, composeRestorationFilter, evaluateRestoration, restoreAudio } from '../src/sonic/restore.mjs';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const canRunFfmpeg = ffmpegAvailable && ffprobeAvailable;

function generateNoisyVoice(target, { duration = 5, noise = '-18dB' } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=200:sample_rate=48000:duration=${duration}`,
    '-f', 'lavfi', '-i', `anoisesrc=color=white:sample_rate=48000:duration=${duration}:amplitude=0.05`,
    '-filter_complex', `[0:a]tremolo=f=4:d=0.8[voice];[voice][1:a]amix=inputs=2:normalize=0,volume=${noise}[out]`,
    '-map', '[out]', '-ac', '1', '-c:a', 'pcm_s16le', target];
  const generated = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, `noisy voice generation failed: ${generated.stderr}`);
}

function generateHum(target, { duration = 4, humHz = 50 } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${duration}`,
    '-f', 'lavfi', '-i', `sine=frequency=${humHz}:sample_rate=48000:duration=${duration}`,
    '-filter_complex', '[0:a]volume=-20dB[v];[1:a]volume=-12dB[h];[v][h]amix=inputs=2:normalize=0[out]',
    '-map', '[out]', '-ac', '1', '-c:a', 'pcm_s16le', target];
  const generated = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(generated.status, 0, `hum generation failed: ${generated.stderr}`);
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

test('restoration chain builder includes hum notches only when a hum frequency is given', () => {
  const plain = buildRestorationChain({ declip: false, declick: false, noiseReduction: 'standard', highpassHz: 80 }, { defects: [] });
  assert.equal(plain.some((stage) => stage.processor === 'bandreject'), false);
  assert.equal(plain.some((stage) => stage.processor === 'afftdn'), true);
  assert.equal(plain.some((stage) => stage.processor === 'highpass'), true);

  const hum = buildRestorationChain({ declip: false, declick: false, noiseReduction: 'off', humHz: 50, highpassHz: 0 }, { defects: [] });
  const notches = hum.filter((stage) => stage.processor === 'bandreject');
  assert.equal(notches.length, 3);
  assert.equal(notches[0].filter.includes('f=50'), true);
  assert.equal(notches[1].filter.includes('f=100'), true);
  assert.equal(notches[2].filter.includes('f=150'), true);
  assert.equal(composeRestorationFilter(hum).includes('bandreject'), true);

  const clipped = buildRestorationChain({ declip: true, declick: false, noiseReduction: 'off', highpassHz: 0 }, { defects: ['Signal reaches full scale; clipping is present or likely.'] });
  assert.equal(clipped.some((stage) => stage.processor === 'adeclip'), true);
});

test('restoration lowers the noise floor and preserves speech-band energy', { skip: !canRunFfmpeg, timeout: 180_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-restore-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = join(workspace, 'noisy.wav');
  generateNoisyVoice(source, { duration: 5 });
  const before = await sha256(source);
  const output = join(workspace, 'out', 'restored.wav');
  const report = await restoreAudio({
    sourcePath: source, destinationPath: output,
    options: { declip: false, declick: false, noiseReduction: 'standard', humHz: null, highpassHz: 80 },
  });
  assert.equal(await sha256(source), before, 'source recording must be unchanged');
  assert.equal(report.qc.passed, true);
  const noiseCheck = report.qc.checks.find((check) => check.name === 'noiseFloor');
  assert.equal(noiseCheck.passed, true, noiseCheck.detail);
  assert.equal(report.after.stats.noiseFloorDb < report.before.stats.noiseFloorDb, true,
    `noise floor did not drop: ${report.before.stats.noiseFloorDb} → ${report.after.stats.noiseFloorDb}`);
  const speechCheck = report.qc.checks.find((check) => check.name === 'speechBandPreserved');
  assert.equal(speechCheck.passed, true, speechCheck.detail);
  assert.equal(report.stages.length > 0, true);
  assert.equal(report.stages.every((stage) => stage.processor && stage.reason), true);
});

test('restoration removes a 50 Hz hum component', { skip: !canRunFfmpeg, timeout: 180_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-hum-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = join(workspace, 'hum.wav');
  generateHum(source, { duration: 4, humHz: 50 });
  const output = join(workspace, 'out', 'restored.wav');
  const report = await restoreAudio({
    sourcePath: source, destinationPath: output,
    options: { declip: false, declick: false, noiseReduction: 'off', humHz: 50, highpassHz: 0 },
  });
  assert.equal(report.qc.passed, true);
  // The low band (which contains the 50 Hz hum) must lose energy after the notch.
  assert.equal(report.after.bandEnergy.low < report.before.bandEnergy.low, true,
    `low band did not drop: ${report.before.bandEnergy.low} → ${report.after.bandEnergy.low}`);
});

test('restoration refuses to overwrite the source and rejects an empty chain', { skip: !canRunFfmpeg, timeout: 60_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sonic-restore-guard-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = join(workspace, 'noisy.wav');
  generateNoisyVoice(source, { duration: 2 });
  await assert.rejects(
    restoreAudio({ sourcePath: source, destinationPath: source, options: { noiseReduction: 'standard' } }),
    /must not overwrite the source/,
  );
  await assert.rejects(
    restoreAudio({ sourcePath: source, destinationPath: join(workspace, 'x.wav'), options: { declip: false, declick: false, noiseReduction: 'off', humHz: null, highpassHz: 0 } }),
    /No restoration processors/,
  );
});

test('restoration QC fails when the noise floor rises', () => {
  const before = { stats: { noiseFloorDb: -50 }, bandEnergy: { lowMid: -30, mid: -30 }, loudness: { truePeakDbtp: -3 } };
  const after = { stats: { noiseFloorDb: -40 }, bandEnergy: { lowMid: -30, mid: -30 }, loudness: { truePeakDbtp: -3 } };
  const result = evaluateRestoration({ before, after });
  assert.equal(result.passed, false);
  assert.equal(result.checks.find((check) => check.name === 'noiseFloor').passed, false);
});
