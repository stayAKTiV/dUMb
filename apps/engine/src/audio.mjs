import { mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { runProcess } from './media.mjs';

export const AUDIO_MASTERING_PROFILES = Object.freeze({
  stereo: { label: 'Stereo podcast', targetLufs: -16, truePeakCeiling: -1.5, loudnessRange: 11 },
  mono: { label: 'Mono podcast (voice)', targetLufs: -19, truePeakCeiling: -1.5, loudnessRange: 11 },
});

const LUFS_LIMITS = { min: -30, max: -10 };
const TRUE_PEAK_LIMITS = { min: -9, max: 0 };
const LRA_LIMITS = { min: 1, max: 25 };
const OUTPUT_SAMPLE_RATE = 48000;
const WAV_BIT_DEPTH = 24;
const MP3_BITRATE_KBPS = 192;
const LOUDNESS_TOLERANCE_LU = 1;
const TRUE_PEAK_TOLERANCE_DB = 0.5;

export function validateMasteringConfig({ profile = 'stereo', targetLufs, truePeakCeiling, loudnessRange } = {}) {
  const base = AUDIO_MASTERING_PROFILES[profile];
  if (!base) throw new Error(`Unknown mastering profile: ${profile}. Available: ${Object.keys(AUDIO_MASTERING_PROFILES).join(', ')}`);
  const config = {
    profile,
    targetLufs: clampNumber(targetLufs ?? base.targetLufs, LUFS_LIMITS.min, LUFS_LIMITS.max, 'targetLufs'),
    truePeakCeiling: clampNumber(truePeakCeiling ?? base.truePeakCeiling, TRUE_PEAK_LIMITS.min, TRUE_PEAK_LIMITS.max, 'truePeakCeiling'),
    loudnessRange: clampNumber(loudnessRange ?? base.loudnessRange, LRA_LIMITS.min, LRA_LIMITS.max, 'loudnessRange'),
  };
  return config;
}

function clampNumber(value, min, max, label) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${label} must be a finite number`);
  if (number < min || number > max) throw new Error(`${label} must be between ${min} and ${max}`);
  return number;
}

export async function detectAudioStreams(filePath) {
  const { stdout } = await runProcess('ffprobe', [
    '-v', 'error', '-select_streams', 'a', '-show_entries',
    'stream=index,codec_name,sample_rate,channels,channel_layout,duration,bit_rate:format=duration,size,bit_rate',
    '-of', 'json', resolve(filePath),
  ], { timeoutMs: 30_000, maxOutput: 8 * 1024 * 1024 });
  let payload;
  try { payload = JSON.parse(stdout.toString('utf8')); }
  catch { throw new Error('FFprobe returned invalid audio metadata'); }
  const streams = (payload.streams ?? []).map((stream) => ({
    index: Number(stream.index),
    codec: stream.codec_name ?? null,
    sampleRate: stream.sample_rate ? Number(stream.sample_rate) : null,
    channels: Number.isInteger(stream.channels) ? stream.channels : null,
    channelLayout: stream.channel_layout ?? null,
    duration: stream.duration !== undefined ? Number(stream.duration) : null,
    bitRate: stream.bit_rate ? Number(stream.bit_rate) : null,
  }));
  const format = payload.format ?? {};
  const formatDuration = Number(format.duration);
  const primary = streams[0] ?? null;
  const duration = primary?.duration ?? (Number.isFinite(formatDuration) ? formatDuration : null);
  return {
    hasAudio: streams.length > 0,
    streamCount: streams.length,
    streams,
    primary,
    duration,
    formatDuration: Number.isFinite(formatDuration) ? formatDuration : null,
    container: format.format_name ?? null,
    sizeBytes: format.size ? Number(format.size) : null,
  };
}

async function parseLoudnessReport(stderr) {
  const text = stderr.toString('utf8');
  const matches = [...text.matchAll(/\{[^{}]*\}/g)];
  for (const match of matches.reverse()) {
    try {
      const report = JSON.parse(match[0]);
      if (report.input_i !== undefined) {
        return {
          inputI: Number(report.input_i),
          inputTp: Number(report.input_tp),
          inputLra: Number(report.input_lra),
          inputThresh: Number(report.input_thresh),
          targetOffset: Number(report.target_offset ?? 0),
        };
      }
    } catch { /* try the next JSON block */ }
  }
  throw new Error('FFmpeg loudness analysis did not produce a measurable report; the audio may be silent or undecodable');
}

export async function measureLoudness(filePath, { signal, onProgress = () => {}, filterPrefix = '' } = {}) {
  onProgress({ stage: 'MEASURING', progress: 12, message: 'Running the first EBU R128 loudness analysis pass.' });
  const { stderr } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', `${filterPrefix}loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json`,
    '-f', 'null', '-',
  ], { timeoutMs: 20 * 60_000, signal, maxOutput: 1024 * 1024 });
  const report = await parseLoudnessReport(stderr);
  if (!Number.isFinite(report.inputI) || report.inputI < -70) {
    throw new Error('The measured integrated loudness is unusable; the audio may be silent');
  }
  onProgress({ stage: 'MEASURING', progress: 34, message: `First pass measured ${report.inputI.toFixed(1)} LUFS integrated, ${report.inputTp.toFixed(1)} dBTP true peak.` });
  return report;
}

function voiceProcessingChain() {
  return [
    'highpass=f=70',
    'lowshelf=f=140:g=-2',
    'equalizer=f=3000:t=q:w=1.4:g=1.5',
    'acompressor=threshold=-18dB:ratio=2.5:attack=15:release=220:makeup=2',
  ].join(',');
}

function masteringFilterChain(measurement, config) {
  const limiterAmplitude = 10 ** (config.truePeakCeiling / 20);
  const loudness = [
    `loudnorm=I=${config.targetLufs}:TP=${config.truePeakCeiling}:LRA=${config.loudnessRange}`,
    `measured_I=${measurement.inputI}`,
    `measured_TP=${measurement.inputTp}`,
    `measured_LRA=${measurement.inputLra}`,
    `measured_thresh=${measurement.inputThresh}`,
    `offset=${measurement.targetOffset}`,
    'linear=true',
  ].join(':');
  return [
    voiceProcessingChain(),
    loudness,
    `alimiter=limit=${limiterAmplitude.toFixed(4)}:level=false:attack=5:release=80`,
  ].join(',');
}

async function renderAudioFile({ sourcePath, destinationPath, filter, codecArgs, signal, duration, onProgress, stage }) {
  await mkdir(dirname(resolve(destinationPath)), { recursive: true });
  await runProcess('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', resolve(sourcePath),
    '-map', '0:a:0', '-vn', '-af', filter, ...codecArgs,
    '-progress', 'pipe:1', '-nostats', resolve(destinationPath),
  ], {
    timeoutMs: Math.max(10 * 60_000, duration * 120_000), signal, maxOutput: 1024 * 1024,
    durationSeconds: duration,
    onProgress: ({ progress }) => onProgress({ stage, progress: 38 + progress * 0.5, message: `FFmpeg rendered ${Math.round(progress)}% of the mastered audio.` }),
  });
  const file = await stat(resolve(destinationPath));
  if (!file.isFile() || file.size < 44) throw new Error('Mastered audio output is empty or unreadable');
  return file.size;
}

const WAV_ARGS = ['-ar', String(OUTPUT_SAMPLE_RATE), '-c:a', 'pcm_s24le'];
const MP3_ARGS = ['-ar', String(OUTPUT_SAMPLE_RATE), '-c:a', 'libmp3lame', '-b:a', `${MP3_BITRATE_KBPS}k`, '-id3v2_version', '3'];

async function probeAudioFile(filePath) {
  const { stdout } = await runProcess('ffprobe', [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries',
    'stream=codec_name,sample_rate,channels,bits_per_raw_sample,bits_per_sample,duration:format=duration',
    '-of', 'json', resolve(filePath),
  ], { timeoutMs: 30_000, maxOutput: 1024 * 1024 });
  const payload = JSON.parse(stdout.toString('utf8'));
  const stream = payload.streams?.[0];
  if (!stream) throw new Error('The rendered output contains no audio stream');
  return {
    codec: stream.codec_name ?? null,
    sampleRate: stream.sample_rate ? Number(stream.sample_rate) : null,
    channels: Number.isInteger(stream.channels) ? stream.channels : null,
    bitDepth: Number(stream.bits_per_raw_sample ?? stream.bits_per_sample) || null,
    duration: Number(stream.duration ?? payload.format?.duration ?? 0),
  };
}

async function verifyLoudness(filePath, config, { signal } = {}) {
  const { stderr } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', `loudnorm=I=${config.targetLufs}:TP=${config.truePeakCeiling}:LRA=${config.loudnessRange}:print_format=json`,
    '-f', 'null', '-',
  ], { timeoutMs: 20 * 60_000, signal, maxOutput: 1024 * 1024 });
  return parseLoudnessReport(stderr);
}

async function validateAudioOutput({ filePath, label, codec, bitDepth, config, sourceDuration, sourceChannels, signal }) {
  const metadata = await probeAudioFile(filePath);
  if (metadata.sampleRate !== OUTPUT_SAMPLE_RATE) throw new Error(`${label} sample rate mismatch: expected ${OUTPUT_SAMPLE_RATE} Hz, got ${metadata.sampleRate} Hz`);
  if (metadata.codec !== codec) throw new Error(`${label} codec mismatch: expected ${codec}, got ${metadata.codec}`);
  if (codec === 'pcm_s24le') {
    if (metadata.bitDepth !== WAV_BIT_DEPTH) throw new Error(`${label} bit depth mismatch: expected ${WAV_BIT_DEPTH}-bit, got ${metadata.bitDepth}-bit`);
  }
  if (sourceChannels && metadata.channels && metadata.channels !== sourceChannels) {
    throw new Error(`${label} channel count changed: expected ${sourceChannels}, got ${metadata.channels}`);
  }
  const tolerance = Math.max(0.5, sourceDuration * 0.02);
  if (Math.abs(metadata.duration - sourceDuration) > tolerance) {
    throw new Error(`${label} duration mismatch: expected about ${sourceDuration.toFixed(2)}s, got ${metadata.duration.toFixed(2)}s`);
  }
  await runProcess('ffmpeg', ['-hide_banner', '-v', 'error', '-i', resolve(filePath), '-f', 'null', '-'], { timeoutMs: 10 * 60_000, maxOutput: 64 * 1024, signal });
  const verification = await verifyLoudness(filePath, config, { signal });
  if (Math.abs(verification.inputI - config.targetLufs) > LOUDNESS_TOLERANCE_LU) {
    throw new Error(`${label} loudness verification failed: measured ${verification.inputI.toFixed(1)} LUFS against a ${config.targetLufs} LUFS target (tolerance ±${LOUDNESS_TOLERANCE_LU} LU)`);
  }
  if (verification.inputTp > config.truePeakCeiling + TRUE_PEAK_TOLERANCE_DB) {
    throw new Error(`${label} true-peak verification failed: measured ${verification.inputTp.toFixed(1)} dBTP against a ${config.truePeakCeiling} dBTP ceiling`);
  }
  return { metadata, verification };
}

export async function masterPodcastAudio({
  sourcePath, destinationPath, distributionPath, config, signal, onProgress = () => {},
}) {
  const settings = validateMasteringConfig(config);
  const source = resolve(sourcePath);
  const masterPath = resolve(destinationPath);
  const mp3Path = resolve(distributionPath ?? masterPath.replace(/\.wav$/i, '.mp3'));
  if (masterPath === source || mp3Path === source) throw new Error('Mastering outputs must not overwrite the source recording');

  onProgress({ stage: 'PROBING', progress: 5, message: 'Detecting audio streams with FFprobe.' });
  const streams = await detectAudioStreams(source);
  if (!streams.hasAudio) throw new Error('The source has no audio stream to master');
  const sourceAudio = streams.primary;
  const sourceDuration = sourceAudio.duration ?? streams.formatDuration;
  if (!Number.isFinite(sourceDuration) || sourceDuration <= 0) throw new Error('The source audio duration could not be determined');

  const measurement = await measureLoudness(source, { signal, onProgress, filterPrefix: `${voiceProcessingChain()},` });
  onProgress({ stage: 'MASTERING', progress: 38, message: 'Applying voice EQ, dynamics, loudness normalization and true-peak limiting.' });
  const filter = masteringFilterChain(measurement, settings);
  const masterSizeBytes = await renderAudioFile({
    sourcePath: source, destinationPath: masterPath, filter, codecArgs: WAV_ARGS,
    signal, duration: sourceDuration, onProgress, stage: 'MASTERING',
  });
  onProgress({ stage: 'MASTERING', progress: 85, message: 'Encoding the MP3 distribution copy.' });
  const distributionSizeBytes = await renderAudioFile({
    sourcePath: source, destinationPath: mp3Path, filter, codecArgs: MP3_ARGS,
    signal, duration: sourceDuration, onProgress, stage: 'MASTERING',
  });

  onProgress({ stage: 'VALIDATING', progress: 90, message: 'Validating outputs: streams, duration, decode and loudness.' });
  const master = await validateAudioOutput({
    filePath: masterPath, label: 'WAV master', codec: 'pcm_s24le', config: settings,
    sourceDuration, sourceChannels: sourceAudio.channels, signal,
  });
  const distribution = await validateAudioOutput({
    filePath: mp3Path, label: 'MP3 distribution copy', codec: 'mp3', config: settings,
    sourceDuration, sourceChannels: sourceAudio.channels, signal,
  });

  return {
    config: settings,
    source: { duration: sourceDuration, channels: sourceAudio.channels, sampleRate: sourceAudio.sampleRate, codec: sourceAudio.codec },
    measurement,
    master: { path: masterPath, sizeBytes: masterSizeBytes, metadata: master.metadata, verification: master.verification },
    distribution: { path: mp3Path, sizeBytes: distributionSizeBytes, metadata: distribution.metadata, verification: distribution.verification },
    completedAt: new Date().toISOString(),
  };
}
