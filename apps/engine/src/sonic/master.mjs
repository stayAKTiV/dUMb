// SONiC mastering runner.
// Orchestrates: diagnose → build chain → measure processed signal → render →
// validate → RMQI scoring → engineering report. Non-destructive: the source
// is only read.
//
// Supports both legacy SONiC profiles and new delivery profiles:
// - production_master: no loudness normalization, only true-peak limiting
// - streaming_master: -14 LUFS, -1 dBTP (default for music)
// - loud_club_master: -9 LUFS, -0.3 dBTP
// - broadcast_master: -23 LUFS, -1 dBTP
// - listening_copy: MP3 192 kbps

import { mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { runProcess } from '../media.mjs';
import { diagnoseAudio, measureLoudnessReport, probeAudio } from './analyze.mjs';
import { buildChain, buildLoudnessTail, composeFilter } from './chain.mjs';
import { validateSonicConfig, validateDeliveryProfile, DELIVERY_PROFILES } from './profiles.mjs';
import { computeRMQI } from './rmqi.mjs';

const OUTPUT_SAMPLE_RATE = 48000;
const WAV_BIT_DEPTH = 24;
const MP3_BITRATE_KBPS = 192;
const LOUDNESS_TOLERANCE_LU = 1;
const TRUE_PEAK_TOLERANCE_DB = 0.5;

const WAV_ARGS = ['-ar', String(OUTPUT_SAMPLE_RATE), '-c:a', 'pcm_s24le'];
const MP3_ARGS = ['-ar', String(OUTPUT_SAMPLE_RATE), '-c:a', 'libmp3lame', '-b:a', `${MP3_BITRATE_KBPS}k`, '-id3v2_version', '3'];

async function renderFile({ sourcePath, destinationPath, filter, codecArgs, signal, duration, onProgress, stage }) {
  await mkdir(dirname(resolve(destinationPath)), { recursive: true });
  await runProcess('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', resolve(sourcePath),
    '-map', '0:a:0', '-vn', '-af', filter, ...codecArgs,
    '-progress', 'pipe:1', '-nostats', resolve(destinationPath),
  ], {
    timeoutMs: Math.max(10 * 60_000, duration * 120_000), signal, maxOutput: 1024 * 1024,
    durationSeconds: duration,
    onProgress: ({ progress }) => onProgress({ stage, progress: 40 + progress * 0.45, message: `FFmpeg rendered ${Math.round(progress)}% of the mastered audio.` }),
  });
  const file = await stat(resolve(destinationPath));
  if (!file.isFile() || file.size < 44) throw new Error('Mastered audio output is empty or unreadable');
  return file.size;
}

async function validateOutput({ filePath, label, codec, config, sourceDuration, sourceChannels, signal, checkLoudness = true }) {
  const metadata = await probeAudio(filePath);
  if (metadata.sampleRate !== OUTPUT_SAMPLE_RATE) throw new Error(`${label} sample rate mismatch: expected ${OUTPUT_SAMPLE_RATE} Hz, got ${metadata.sampleRate} Hz`);
  if (metadata.codec !== codec) throw new Error(`${label} codec mismatch: expected ${codec}, got ${metadata.codec}`);
  if (codec === 'pcm_s24le' && metadata.bitDepth !== WAV_BIT_DEPTH) throw new Error(`${label} bit depth mismatch: expected ${WAV_BIT_DEPTH}-bit, got ${metadata.bitDepth}-bit`);
  if (sourceChannels && metadata.channels && metadata.channels !== sourceChannels) throw new Error(`${label} channel count changed: expected ${sourceChannels}, got ${metadata.channels}`);
  const tolerance = Math.max(0.5, sourceDuration * 0.02);
  if (Math.abs(metadata.duration - sourceDuration) > tolerance) throw new Error(`${label} duration mismatch: expected about ${sourceDuration.toFixed(2)}s, got ${metadata.duration.toFixed(2)}s`);
  // Full decode validation
  await runProcess('ffmpeg', ['-hide_banner', '-v', 'error', '-i', resolve(filePath), '-f', 'null', '-'], { timeoutMs: 10 * 60_000, maxOutput: 64 * 1024, signal });
  // Independent post-render measurement
  const verification = await measureLoudnessReport(filePath, { signal });
  if (checkLoudness && config.targetLufs !== null && config.targetLufs !== undefined) {
    if (Math.abs(verification.integratedLufs - config.targetLufs) > LOUDNESS_TOLERANCE_LU) {
      throw new Error(`${label} loudness verification failed: measured ${verification.integratedLufs.toFixed(1)} LUFS against a ${config.targetLufs} LUFS target (tolerance ±${LOUDNESS_TOLERANCE_LU} LU)`);
    }
  }
  if (verification.truePeakDbtp > config.truePeakCeiling + TRUE_PEAK_TOLERANCE_DB) {
    throw new Error(`${label} true-peak verification failed: measured ${verification.truePeakDbtp.toFixed(1)} dBTP against a ${config.truePeakCeiling} dBTP ceiling`);
  }
  return { metadata, verification };
}

// Full SONiC master: diagnose, build chain, two-pass loudness, render WAV+MP3,
// validate, compute RMQI, and return a comprehensive engineering report.
export async function masterWithSonic({
  sourcePath, destinationPath, distributionPath, config, signal, onProgress = () => {},
}) {
  // Resolve config: either a legacy SONiC profile or a delivery profile
  let settings;
  let deliveryProfile = null;
  if (config.delivery) {
    deliveryProfile = validateDeliveryProfile(config);
    // Map delivery profile to SONiC config
    settings = validateSonicConfig({
      profile: config.profile ?? 'music_streaming',
      targetLufs: deliveryProfile.targetLufs ?? config.targetLufs,
      truePeakCeiling: deliveryProfile.truePeakCeiling ?? config.truePeakCeiling,
      loudnessRange: deliveryProfile.loudnessRange ?? config.loudnessRange,
      tone: config.tone,
      dynamics: config.dynamics,
      noiseReduction: config.noiseReduction,
    });
    settings.delivery = deliveryProfile;
  } else {
    settings = validateSonicConfig(config);
  }

  const source = resolve(sourcePath);
  const masterPath = resolve(destinationPath);
  const mp3Path = resolve(distributionPath ?? masterPath.replace(/\.wav$/i, '.mp3'));
  if (masterPath === source || mp3Path === source) throw new Error('Mastering outputs must not overwrite the source recording');

  onProgress({ stage: 'DIAGNOSING', progress: 3, message: 'Running the SONiC diagnostic analysis.' });
  const diagnosis = await diagnoseAudio(source, { signal, onProgress: (event) => onProgress({ ...event, progress: 3 + event.progress * 0.25 }) });
  const sourceDuration = diagnosis.metadata.duration;
  if (!Number.isFinite(sourceDuration) || sourceDuration <= 0) throw new Error('The source audio duration could not be determined');

  onProgress({ stage: 'PLANNING', progress: 30, message: 'Building the processing chain from the diagnosis.' });
  const stages = buildChain(settings, diagnosis);
  const chainFilter = composeFilter(stages);

  // First pass: measure the processed signal so loudnorm's linear gain is exact.
  // Skip if production master (no loudness normalization)
  let processedMeasurement = null;
  let tail = [];
  if (settings.targetLufs !== null && settings.targetLufs !== undefined) {
    onProgress({ stage: 'MEASURING', progress: 35, message: 'Measuring the processed signal for two-pass loudness normalization.' });
    processedMeasurement = await measureLoudnessReport(source, { signal, filterPrefix: chainFilter ? `${chainFilter},` : '' });
    tail = buildLoudnessTail(settings, processedMeasurement);
  } else {
    // Production master: only limiter, no loudness normalization
    onProgress({ stage: 'MEASURING', progress: 35, message: 'Production master: skipping loudness normalization.' });
    tail = buildLoudnessTail(settings, { integratedLufs: 0, truePeakDbtp: 0, loudnessRange: 0, thresholdLufs: 0, targetOffset: 0 });
  }
  const fullFilter = [...stages, ...tail].map((stage) => stage.filter).join(',');

  onProgress({ stage: 'MASTERING', progress: 40, message: 'Rendering the mastered WAV and MP3.' });
  const masterSizeBytes = await renderFile({
    sourcePath: source, destinationPath: masterPath, filter: fullFilter, codecArgs: WAV_ARGS,
    signal, duration: sourceDuration, onProgress, stage: 'MASTERING',
  });
  const distributionSizeBytes = await renderFile({
    sourcePath: source, destinationPath: mp3Path, filter: fullFilter, codecArgs: MP3_ARGS,
    signal, duration: sourceDuration, onProgress, stage: 'MASTERING',
  });

  onProgress({ stage: 'VALIDATING', progress: 90, message: 'Validating outputs: streams, duration, decode and loudness.' });
  const checkLoudness = settings.targetLufs !== null && settings.targetLufs !== undefined;
  const master = await validateOutput({
    filePath: masterPath, label: 'WAV master', codec: 'pcm_s24le', config: settings,
    sourceDuration, sourceChannels: diagnosis.metadata.channels, signal, checkLoudness,
  });
  const distribution = await validateOutput({
    filePath: mp3Path, label: 'MP3 distribution copy', codec: 'mp3', config: settings,
    sourceDuration, sourceChannels: diagnosis.metadata.channels, signal, checkLoudness,
  });

  // Compute RMQI on the final master
  onProgress({ stage: 'SCORING', progress: 95, message: 'Computing RMQI quality assessment.' });
  const masterAnalysis = await diagnoseAudio(masterPath, { signal });
  const rmqi = computeRMQI(masterAnalysis);

  const report = {
    engine: { name: 'SONiC', version: '2.0', rmqiVersion: '1.0' },
    config: settings,
    deliveryProfile,
    source: {
      duration: sourceDuration, channels: diagnosis.metadata.channels,
      sampleRate: diagnosis.metadata.sampleRate, codec: diagnosis.metadata.codec,
    },
    diagnosis: {
      loudness: diagnosis.loudness,
      loudnessDynamic: diagnosis.loudnessDynamic,
      stats: diagnosis.stats,
      bandEnergy: diagnosis.bandEnergy,
      correlation: diagnosis.correlation,
      midSide: diagnosis.midSide,
      distortion: diagnosis.distortion,
      transients: diagnosis.transients,
      snrDb: diagnosis.snrDb,
      noiseFloorDb: diagnosis.noiseFloorDb,
      classification: diagnosis.classification,
      defects: diagnosis.defects,
      strengths: diagnosis.strengths,
      risks: diagnosis.risks,
    },
    chain: [...stages, ...tail].map(({ id, processor, stage, reason }) => ({ id, processor, stage, reason })),
    measurement: processedMeasurement,
    master: { path: masterPath, sizeBytes: masterSizeBytes, metadata: master.metadata, verification: master.verification },
    distribution: { path: mp3Path, sizeBytes: distributionSizeBytes, metadata: distribution.metadata, verification: distribution.verification },
    rmqi,
    qcPassed: rmqi.qcDecision === 'PASS' || rmqi.qcDecision === 'CONDITIONAL_PASS',
    completedAt: new Date().toISOString(),
  };
  return report;
}
