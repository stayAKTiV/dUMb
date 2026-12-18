// SONiC restoration pipeline (Phase 3).
// Declip → de-click → spectral denoise → hum notch → rumble high-pass.
// Read-only on the source; writes a fresh restored file and a QC report.

import { mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { runProcess } from '../media.mjs';
import { diagnoseAudio, measureBandEnergy, measureLoudnessReport, measureSignalStats } from './analyze.mjs';
import { NOISE_PRESETS } from './profiles.mjs';

const RESTORE_TIMEOUT = 20 * 60_000;

// Build the restoration filter list from options + diagnosis.
// Every stage carries a reason so the report can explain itself.
export function buildRestorationChain(options = {}, diagnosis = {}) {
  const {
    declip = true, declick = true, noiseReduction = 'standard',
    humHz = null, highpassHz = 80,
  } = options;
  const defects = diagnosis.defects ?? [];
  const hasClipping = defects.some((d) => d.includes('clipping'));
  const stages = [];

  if (declip && (hasClipping || options.forceDeclip)) {
    stages.push({
      id: 'declip', processor: 'adeclip',
      filter: 'adeclip=window=55:overlap=75:arorder=8:threshold=10',
      reason: 'Clipping detected; autoregressive declip attempt.',
    });
  }
  if (declick) {
    stages.push({
      id: 'declick', processor: 'adeclick',
      filter: 'adeclick=window=55:overlap=75:arorder=2:threshold=2:burst=2',
      reason: 'Impulsive click/pop reduction.',
    });
  }
  const noise = NOISE_PRESETS[noiseReduction];
  // Apply highpass BEFORE afftdn — denoising after highpass avoids
  // the denoiser trying to reduce noise in frequencies that were already
  // removed, which can introduce artifacts.
  if (highpassHz && highpassHz > 0) {
    stages.push({
      id: 'rumble', processor: 'highpass',
      filter: `highpass=f=${highpassHz}`,
      reason: `Remove rumble and handling noise below ${highpassHz} Hz.`,
    });
  }
  if (noise) {
    stages.push({
      id: 'denoise', processor: 'afftdn',
      filter: `afftdn=nr=${noise.nr}:nf=${noise.nf}:tn=${noise.tn}`,
      reason: `Spectral denoise (${noiseReduction}, ${noise.nr} dB).`,
    });
  }
  if (humHz === 50 || humHz === 60) {
    // Notch the fundamental and its first two harmonics.
    for (const harmonic of [1, 2, 3]) {
      const f = humHz * harmonic;
      stages.push({
        id: `hum-${f}`, processor: 'bandreject',
        filter: `bandreject=f=${f}:width_type=h:w=6`,
        reason: `Mains hum notch at ${f} Hz.`,
      });
    }
  }
  return stages;
}

export function composeRestorationFilter(stages) {
  return stages.map((stage) => stage.filter).join(',');
}

async function renderRestored({ sourcePath, destinationPath, filter, signal, duration, onProgress }) {
  await mkdir(dirname(resolve(destinationPath)), { recursive: true });
  await runProcess('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', resolve(sourcePath),
    '-map', '0:a:0', '-vn', '-af', filter,
    '-ar', '48000', '-c:a', 'pcm_s24le',
    '-progress', 'pipe:1', '-nostats', resolve(destinationPath),
  ], {
    timeoutMs: Math.max(10 * 60_000, (duration ?? 0) * 120_000), signal, maxOutput: 1024 * 1024,
    durationSeconds: duration,
    onProgress: ({ progress }) => onProgress({ stage: 'RESTORING', progress: 20 + progress * 0.6, message: `FFmpeg restored ${Math.round(progress)}% of the audio.` }),
  });
  const file = await stat(resolve(destinationPath));
  if (!file.isFile() || file.size < 44) throw new Error('Restored audio output is empty or unreadable');
  return file.size;
}

// Restoration quality check: the noise floor must not rise, the speech band
// (300 Hz–4 kHz) must be preserved within tolerance, and the file must decode.
export function evaluateRestoration({ before, after }) {
  const checks = [];
  const noiseBefore = before.stats.noiseFloorDb;
  const noiseAfter = after.stats.noiseFloorDb;
  if (noiseBefore !== null && noiseAfter !== null) {
    const delta = noiseAfter - noiseBefore;
    checks.push({
      name: 'noiseFloor',
      passed: delta <= 0.5, // noise floor may not get worse (0.5 dB tolerance)
      detail: `noise floor ${noiseBefore.toFixed(1)} → ${noiseAfter.toFixed(1)} dB (Δ ${delta.toFixed(1)} dB)`,
    });
  }
  // Sum band energy in linear power, not in dB (adding dB values is meaningless).
  const powerSumDb = (bandEnergy) => {
    const lowMid = bandEnergy?.lowMid ?? null;
    const mid = bandEnergy?.mid ?? null;
    if (lowMid === null || mid === null) return null;
    return 10 * Math.log10(10 ** (lowMid / 10) + 10 ** (mid / 10));
  };
  const speechBefore = powerSumDb(before.bandEnergy);
  const speechAfter = powerSumDb(after.bandEnergy);
  const speechDelta = speechBefore === null || speechAfter === null ? 0 : Math.abs(speechAfter - speechBefore);
  checks.push({
    name: 'speechBandPreserved',
    passed: speechDelta <= 6,
    detail: `speech-band energy ${speechBefore.toFixed(1)} → ${speechAfter.toFixed(1)} dB (Δ ${speechDelta.toFixed(1)} dB)`,
  });
  checks.push({
    name: 'truePeakSafe',
    passed: after.loudness.truePeakDbtp <= 0,
    detail: `true peak ${after.loudness.truePeakDbtp.toFixed(1)} dBTP`,
  });
  return { checks, passed: checks.every((check) => check.passed) };
}

// Full restoration run. Returns a report with before/after diagnostics and QC.
export async function restoreAudio({
  sourcePath, destinationPath, options = {}, signal, onProgress = () => {},
}) {
  const source = resolve(sourcePath);
  const output = resolve(destinationPath);
  if (output === source) throw new Error('Restoration output must not overwrite the source recording');

  onProgress({ stage: 'DIAGNOSING', progress: 3, message: 'Diagnosing the source before restoration.' });
  const before = await diagnoseAudio(source, { signal });
  const stages = buildRestorationChain(options, before);
  if (stages.length === 0) throw new Error('No restoration processors were selected');
  const filter = composeRestorationFilter(stages);

  onProgress({ stage: 'RESTORING', progress: 20, message: 'Applying restoration filters.' });
  const sizeBytes = await renderRestored({
    sourcePath: source, destinationPath: output, filter, signal,
    duration: before.metadata.duration, onProgress,
  });

  onProgress({ stage: 'VALIDATING', progress: 85, message: 'Re-measuring the restored audio for quality control.' });
  const statsAfter = await measureSignalStats(output, { signal });
  const bandAfter = await measureBandEnergy(output, { signal });
  const loudnessAfter = await measureLoudnessReport(output, { signal });
  const after = { stats: statsAfter, bandEnergy: bandAfter, loudness: loudnessAfter };

  const qc = evaluateRestoration({ before, after });
  if (!qc.passed) {
    const failed = qc.checks.filter((check) => !check.passed).map((check) => check.detail).join('; ');
    throw new Error(`Restoration quality check failed: ${failed}`);
  }

  return {
    before: {
      loudness: before.loudness, stats: before.stats, bandEnergy: before.bandEnergy,
      defects: before.defects, snrDb: before.snrDb,
    },
    after: {
      loudness: loudnessAfter, stats: statsAfter, bandEnergy: bandAfter,
    },
    stages: stages.map(({ id, processor, reason }) => ({ id, processor, reason })),
    qc,
    output: { path: output, sizeBytes },
    completedAt: new Date().toISOString(),
  };
}
