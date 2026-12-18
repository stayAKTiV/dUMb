// SONiC diagnostic analysis engine.
// Read-only: every function here inspects a file and returns measurements.
// Nothing in this module writes to the source recording.

import { resolve } from 'node:path';
import { runProcess } from '../media.mjs';

const PROBE_TIMEOUT = 30_000;
const ANALYSIS_TIMEOUT = 20 * 60_000;

export async function probeAudio(filePath) {
  const { stdout } = await runProcess('ffprobe', [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries',
    'stream=index,codec_name,sample_rate,channels,channel_layout,bits_per_raw_sample,bits_per_sample,duration,bit_rate:format=format_name,duration,size,bit_rate',
    '-of', 'json', resolve(filePath),
  ], { timeoutMs: PROBE_TIMEOUT, maxOutput: 4 * 1024 * 1024 });
  let payload;
  try { payload = JSON.parse(stdout.toString('utf8')); }
  catch { throw new Error('FFprobe returned invalid audio metadata'); }
  const stream = payload.streams?.[0];
  if (!stream) throw new Error('The source has no audio stream');
  const format = payload.format ?? {};
  const duration = Number(stream.duration ?? format.duration);
  return {
    codec: stream.codec_name ?? null,
    sampleRate: stream.sample_rate ? Number(stream.sample_rate) : null,
    channels: Number.isInteger(stream.channels) ? stream.channels : null,
    channelLayout: stream.channel_layout ?? null,
    bitDepth: Number(stream.bits_per_raw_sample ?? stream.bits_per_sample) || null,
    bitRate: stream.bit_rate ? Number(stream.bit_rate) : null,
    container: format.format_name ?? null,
    duration: Number.isFinite(duration) ? duration : null,
    sizeBytes: format.size ? Number(format.size) : null,
  };
}

function parseLoudnessJson(stderr) {
  const text = stderr.toString('utf8');
  const matches = [...text.matchAll(/\{[^{}]*\}/g)];
  for (const match of matches.reverse()) {
    try {
      const report = JSON.parse(match[0]);
      if (report.input_i !== undefined) {
        return {
          integratedLufs: Number(report.input_i),
          truePeakDbtp: Number(report.input_tp),
          loudnessRange: Number(report.input_lra),
          thresholdLufs: Number(report.input_thresh),
          targetOffset: Number(report.target_offset ?? 0),
        };
      }
    } catch { /* next block */ }
  }
  throw new Error('Loudness analysis produced no measurable report; the audio may be silent or undecodable');
}

export async function measureLoudnessReport(filePath, { signal, filterPrefix = '' } = {}) {
  const { stderr } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', `${filterPrefix}loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json`,
    '-f', 'null', '-',
  ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 1024 * 1024 });
  return parseLoudnessJson(stderr);
}

// astats over the whole file: peak, RMS, DC offset, crest factor, flat factor
// (a flat factor above ~0.5 with a high peak count is a clipping indicator).
export async function measureSignalStats(filePath, { signal } = {}) {
  const { stderr } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', 'astats=metadata=0:reset=0', '-f', 'null', '-',
  ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 1024 * 1024 });
  const text = stderr.toString('utf8');
  const overallIndex = text.lastIndexOf('Overall');
  const section = overallIndex >= 0 ? text.slice(overallIndex) : text;
  const grab = (label) => {
    const match = new RegExp(`${label}:\\s*(-?[0-9.]+)`).exec(section)
      ?? new RegExp(`${label}:\\s*(-?[0-9.]+)`).exec(text);
    return match ? Number(match[1]) : null;
  };
  const peakDay = grab('Peak level dB');
  const rmsDay = grab('RMS level dB');
  const crest = grab('Crest factor')
    ?? (peakDay !== null && rmsDay !== null && rmsDay !== 0 ? (peakDay - rmsDay) : null);
  return {
    peakLevelDb: peakDay,
    rmsLevelDb: rmsDay,
    dcOffset: grab('DC offset'),
    crestFactor: crest,
    flatFactor: grab('Flat factor'),
    peakCount: grab('Peak count'),
    noiseFloorDb: grab('Noise floor dB'),
    dynamicRangeDb: grab('Dynamic range'),
    zeroCrossingsRate: grab('Zero crossings rate'),
  };
}

// Per-band RMS in dBFS. Four bands: low (<250 Hz), low-mid (250–1k),
// mid (1k–4k), high (>4k). Used for tonal-balance diagnosis.
export async function measureBandEnergy(filePath, { signal } = {}) {
  const bands = [
    { name: 'low', filter: 'lowpass=f=250' },
    { name: 'lowMid', filter: 'highpass=f=250,lowpass=f=1000' },
    { name: 'mid', filter: 'highpass=f=1000,lowpass=f=4000' },
    { name: 'high', filter: 'highpass=f=4000' },
  ];
  const results = {};
  for (const band of bands) {
    const { stderr } = await runProcess('ffmpeg', [
      '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
      '-af', `${band.filter},astats=metadata=0:reset=0`, '-f', 'null', '-',
    ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 1024 * 1024 });
    const text = stderr.toString('utf8');
    const overallIndex = text.lastIndexOf('Overall');
    const section = overallIndex >= 0 ? text.slice(overallIndex) : text;
    const match = /RMS level dB:\s*(-?[0-9.]+)/.exec(section);
    results[band.name] = match ? Number(match[1]) : null;
  }
  return results;
}

// Stereo phase correlation via aphasemeter. Returns the mean phase value in
// [-1, 1]; +1 is fully correlated (mono), 0 is uncorrelated, negative is
// out-of-phase and mono-incompatible.
export async function measureStereoCorrelation(filePath, { signal } = {}) {
  const { stderr } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', 'aphasemeter=video=0,ametadata=print:key=lavfi.aphasemeter.phase',
    '-f', 'null', '-',
  ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 4 * 1024 * 1024 });
  const values = [...stderr.toString('utf8').matchAll(/lavfi\.aphasemeter\.phase=(-?[0-9.]+)/g)]
    .map((match) => Number(match[1]))
    .filter(Number.isFinite);
  if (values.length === 0) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const min = Math.min(...values);
  return { mean, min, samples: values.length };
}

// Silence / dropout detection. Returns the silent regions and their total share.
export async function detectSilence(filePath, { signal, noiseDb = -50, minDuration = 0.5 } = {}) {
  const { stderr } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', `silencedetect=noise=${noiseDb}dB:d=${minDuration}`, '-f', 'null', '-',
  ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 1024 * 1024 });
  const text = stderr.toString('utf8');
  const starts = [...text.matchAll(/silence_start:\s*(-?[0-9.]+)/g)].map((m) => Number(m[1]));
  const ends = [...text.matchAll(/silence_end:\s*(-?[0-9.]+)/g)].map((m) => Number(m[1]));
  const regions = starts.map((start, index) => ({ start, end: ends[index] ?? null }));
  const total = regions.reduce((sum, region) => sum + ((region.end ?? region.start) - region.start), 0);
  return { regions, totalSeconds: total, count: regions.length };
}

// Clipping detection: count samples at or above the full-scale threshold using
// astats' peak count and flat factor, plus a direct sample-level check via
// volumedetect for the maximum sample value.
export async function detectClipping(filePath, { signal } = {}) {
  const { stderr } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', 'volumedetect', '-f', 'null', '-',
  ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 1024 * 1024 });
  const text = stderr.toString('utf8');
  const maxMatch = /max_volume:\s*(-?[0-9.]+)/.exec(text);
  const meanMatch = /mean_volume:\s*(-?[0-9.]+)/.exec(text);
  const maxVolume = maxMatch ? Number(maxMatch[1]) : null;
  const meanVolume = meanMatch ? Number(meanMatch[1]) : null;
  return {
    maxVolumeDb: maxVolume,
    meanVolumeDb: meanVolume,
    atFullScale: maxVolume !== null && maxVolume >= -0.1,
  };
}

// Classify the recording from measured facts. This is a heuristic, not a
// semantic classifier: it uses channel count, loudness range, crest factor and
// spectral balance to pick the most likely domain.
export function classifyRecording({ channels, loudnessRange, crestFactor, bandEnergy, duration }) {
  const low = bandEnergy?.low ?? -60;
  const mid = bandEnergy?.mid ?? -60;
  const high = bandEnergy?.high ?? -60;
  const lowDominant = low > mid + 3;
  const wideLra = (loudnessRange ?? 0) > 12;
  const mono = channels === 1;
  if (mono && (loudnessRange ?? 0) <= 12) return { domain: 'podcast', confidence: 0.7, reason: 'mono, narrow loudness range' };
  if (lowDominant && (crestFactor ?? 0) > 8) return { domain: 'music', confidence: 0.65, reason: 'low-end dominant with high crest factor' };
  if (wideLra && !lowDominant) return { domain: 'live', confidence: 0.55, reason: 'wide loudness range, non-music balance' };
  if ((duration ?? 0) > 1800 && !lowDominant) return { domain: 'podcast', confidence: 0.6, reason: 'long-form, non-music balance' };
  return { domain: 'music', confidence: 0.5, reason: 'default: stereo, music-like balance' };
}

// Full diagnostic report. Runs every measurement and returns a structured
// report with strengths, defects, risks and a recommended chain.
export async function diagnoseAudio(filePath, { signal, onProgress = () => {} } = {}) {
  onProgress({ stage: 'PROBING', progress: 5, message: 'Probing audio stream metadata.' });
  const metadata = await probeAudio(filePath);
  onProgress({ stage: 'MEASURING', progress: 15, message: 'Measuring EBU R128 loudness and true peak.' });
  const loudness = await measureLoudnessReport(filePath, { signal });
  onProgress({ stage: 'MEASURING', progress: 35, message: 'Measuring signal statistics, DC offset and crest factor.' });
  const stats = await measureSignalStats(filePath, { signal });
  onProgress({ stage: 'MEASURING', progress: 50, message: 'Measuring per-band energy balance.' });
  const bandEnergy = await measureBandEnergy(filePath, { signal });
  onProgress({ stage: 'MEASURING', progress: 70, message: 'Measuring stereo phase correlation.' });
  const correlation = metadata.channels === 2 ? await measureStereoCorrelation(filePath, { signal }) : null;
  onProgress({ stage: 'MEASURING', progress: 80, message: 'Detecting silence and dropout regions.' });
  const silence = await detectSilence(filePath, { signal });
  onProgress({ stage: 'MEASURING', progress: 88, message: 'Checking for clipping.' });
  const clipping = await detectClipping(filePath, { signal });

  const noiseFloorDb = stats.noiseFloorDb;
  const snrDb = noiseFloorDb !== null && stats.rmsLevelDb !== null ? stats.rmsLevelDb - noiseFloorDb : null;
  const classification = classifyRecording({
    channels: metadata.channels, loudnessRange: loudness.loudnessRange,
    crestFactor: stats.crestFactor, bandEnergy, duration: metadata.duration,
  });

  const defects = [];
  const strengths = [];
  const risks = [];

  if (clipping.atFullScale) defects.push('Signal reaches full scale; clipping is present or likely.');
  if (stats.dcOffset !== null && Math.abs(stats.dcOffset) > 0.001) defects.push(`DC offset of ${stats.dcOffset.toFixed(4)} detected.`);
  if (correlation && correlation.mean < 0.2) defects.push(`Stereo correlation is low (${correlation.mean.toFixed(2)}); mono compatibility is at risk.`);
  if (correlation && correlation.mean < 0) defects.push('Stereo signal is out of phase; mono fold-down will cancel.');
  if (snrDb !== null && snrDb < 20) defects.push(`Signal-to-noise ratio is low (${snrDb.toFixed(1)} dB).`);
  if (silence.count > 0 && silence.totalSeconds > 1) defects.push(`${silence.count} silent region(s) totalling ${silence.totalSeconds.toFixed(1)} s detected.`);
  if (bandEnergy.low !== null && bandEnergy.mid !== null && bandEnergy.low > bandEnergy.mid + 6) defects.push('Low end is dominant; mix may be muddy.');
  if (bandEnergy.high !== null && bandEnergy.mid !== null && bandEnergy.high < bandEnergy.mid - 18) defects.push('High-frequency energy is low; recording may sound dull.');
  if (loudness.loudnessRange > 15) defects.push(`Loudness range is wide (${loudness.loudnessRange.toFixed(1)} LU); dynamic consistency is low.`);

  if (snrDb !== null && snrDb >= 30) strengths.push('Good signal-to-noise ratio.');
  if (correlation && correlation.mean >= 0.5) strengths.push('Healthy stereo correlation; mono-compatible.');
  if (loudness.truePeakDbtp <= -1) strengths.push('True peak is below -1 dBTP; headroom is available.');
  if (loudness.loudnessRange <= 12) strengths.push('Loudness range is controlled.');

  if (clipping.atFullScale) risks.push('Clipping repair is approximate; clipped detail cannot be fully recovered.');
  if (snrDb !== null && snrDb < 20) risks.push('Aggressive noise reduction may introduce artifacts; use conservative settings.');
  if (correlation && correlation.mean < 0.2) risks.push('Stereo widening would worsen mono compatibility; avoid widening.');
  if (loudness.loudnessRange > 15) risks.push('Loudness normalization may require dynamic mode; verify output loudness.');

  const recommendedChain = buildRecommendedChain({ classification, defects, loudness, stats, bandEnergy, correlation });

  return {
    metadata,
    loudness,
    stats,
    bandEnergy,
    correlation,
    silence,
    clipping,
    noiseFloorDb,
    snrDb,
    classification,
    defects,
    strengths,
    risks,
    recommendedChain,
    diagnosedAt: new Date().toISOString(),
  };
}

function buildRecommendedChain({ classification, defects, loudness, stats, bandEnergy, correlation }) {
  const chain = [];
  const hasNoise = defects.some((d) => d.includes('Signal-to-noise'));
  const hasClipping = defects.some((d) => d.includes('clipping'));
  const hasDc = defects.some((d) => d.includes('DC offset'));
  const hasLowEnd = defects.some((d) => d.includes('Low end'));
  const hasDull = defects.some((d) => d.includes('High-frequency'));
  const hasPhase = defects.some((d) => d.includes('phase') || d.includes('correlation'));

  if (hasClipping) chain.push({ stage: 'restore', processor: 'adeclip', reason: 'Clipping detected; attempt declip.' });
  if (hasNoise) chain.push({ stage: 'restore', processor: 'afftdn', reason: 'Low SNR; spectral denoise.' });
  if (hasDc) chain.push({ stage: 'restore', processor: 'highpass', reason: 'DC offset; high-pass filter.' });
  chain.push({ stage: 'eq', processor: 'equalizer', reason: 'Corrective tonal balance.' });
  if (hasLowEnd) chain.push({ stage: 'eq', processor: 'lowshelf', reason: 'Reduce low-end dominance.' });
  if (hasDull) chain.push({ stage: 'eq', processor: 'highshelf', reason: 'Add high-frequency air.' });
  chain.push({ stage: 'dynamics', processor: 'acompressor', reason: 'Control dynamic range.' });
  if (classification.domain === 'podcast' || classification.domain === 'voice') {
    chain.push({ stage: 'dynamics', processor: 'deesser', reason: 'Control sibilance on voice.' });
  }
  if (hasPhase) chain.push({ stage: 'stereo', processor: 'stereotools', reason: 'Correct stereo phase.' });
  chain.push({ stage: 'limit', processor: 'alimiter', reason: 'True-peak limiting.' });
  chain.push({ stage: 'loudness', processor: 'loudnorm', reason: 'Two-pass EBU R128 normalization.' });
  return chain;
}
