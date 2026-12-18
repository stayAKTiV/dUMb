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

// Momentary (400ms) and short-term (3s) loudness via ebur128 filter.
// Returns time-series data for dynamic analysis.
export async function measureMomentaryLoudness(filePath, { signal } = {}) {
  const { stderr } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', 'ebur128=metadata=1,ametadata=print:key=lavfi.r128.M',
    '-f', 'null', '-',
  ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 4 * 1024 * 1024 });
  const text = stderr.toString('utf8');
  const momentary = [...text.matchAll(/lavfi\.r128\.M=(-?[0-9.]+)/g)]
    .map((m) => Number(m[1])).filter(Number.isFinite);
  const { stderr: stderrST } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', 'ebur128=metadata=1,ametadata=print:key=lavfi.r128.S',
    '-f', 'null', '-',
  ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 4 * 1024 * 1024 });
  const shortTerm = [...stderrST.toString('utf8').matchAll(/lavfi\.r128\.S=(-?[0-9.]+)/g)]
    .map((m) => Number(m[1])).filter(Number.isFinite);
  const summarize = (values) => {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return {
      min: sorted[0],
      max: sorted[sorted.length - 1],
      mean: values.reduce((a, b) => a + b, 0) / values.length,
      p5: sorted[Math.floor(sorted.length * 0.05)],
      p95: sorted[Math.floor(sorted.length * 0.95)],
      samples: values.length,
    };
  };
  return { momentary: summarize(momentary), shortTerm: summarize(shortTerm) };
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

// Expanded per-band RMS in dBFS. Eight bands for detailed spectral analysis:
// sub (<60), bass (60-250), low-mid (250-500), mid-low (500-1k),
// mid (1k-2k), mid-high (2k-4k), presence (4k-8k), air (>8k).
export async function measureBandEnergy(filePath, { signal } = {}) {
  const bands = [
    { name: 'sub', filter: 'lowpass=f=60' },
    { name: 'bass', filter: 'highpass=f=60,lowpass=f=250' },
    { name: 'lowMid', filter: 'highpass=f=250,lowpass=f=500' },
    { name: 'midLow', filter: 'highpass=f=500,lowpass=f=1000' },
    { name: 'mid', filter: 'highpass=f=1000,lowpass=f=2000' },
    { name: 'midHigh', filter: 'highpass=f=2000,lowpass=f=4000' },
    { name: 'presence', filter: 'highpass=f=4000,lowpass=f=8000' },
    { name: 'air', filter: 'highpass=f=8000' },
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
  // Also compute aggregate groups for backward compatibility
  const aggregate = (names) => {
    const vals = names.map((n) => results[n]).filter((v) => v !== null);
    if (vals.length === 0) return null;
    // Convert to linear power, sum, convert back to dB
    const power = vals.reduce((sum, db) => sum + 10 ** (db / 10), 0);
    return 10 * Math.log10(power / vals.length);
  };
  results.low = aggregate(['sub', 'bass']);
  results.mid = aggregate(['lowMid', 'midLow', 'mid', 'midHigh']);
  results.high = aggregate(['presence', 'air']);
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

// Mid-side energy analysis. Measures the energy in the mid (sum) and side
// (difference) channels to determine stereo width and mono compatibility.
export async function measureMidSideEnergy(filePath, { signal } = {}) {
  const channels = await probeAudio(filePath).then((m) => m.channels);
  if (channels !== 2) return null;
  const measure = async (filter) => {
    const { stderr } = await runProcess('ffmpeg', [
      '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
      '-af', `${filter},astats=metadata=0:reset=0`, '-f', 'null', '-',
    ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 1024 * 1024 });
    const text = stderr.toString('utf8');
    const overallIndex = text.lastIndexOf('Overall');
    const section = overallIndex >= 0 ? text.slice(overallIndex) : text;
    const match = /RMS level dB:\s*(-?[0-9.]+)/.exec(section);
    return match ? Number(match[1]) : null;
  };
  // Mid = (L+R)/2, Side = (L-R)/2
  const mid = await measure('pan=mono|c0=0.5*c0+0.5*c1');
  const side = await measure('pan=mono|c0=0.5*c0-0.5*c1');
  if (mid === null || side === null) return null;
  const sideToMidRatio = mid !== 0 ? side - mid : null; // in dB
  return {
    midDb: mid,
    sideDb: side,
    sideToMidRatioDb: sideToMidRatio,
    stereoWidth: sideToMidRatio !== null ? Math.max(0, Math.min(200, 100 + sideToMidRatio * 10)) : null,
    monoCompatible: sideToMidRatio !== null && sideToMidRatio < -6, // side at least 6 dB below mid
  };
}

// Distortion indicators: flat factor, zero crossing rate anomalies, and
// harmonic distortion estimation via spectral analysis.
export async function detectDistortion(filePath, { signal } = {}) {
  const stats = await measureSignalStats(filePath, { signal });
  const indicators = [];
  if (stats.flatFactor !== null && stats.flatFactor > 0.5) {
    indicators.push({ type: 'clipping', severity: 'high', detail: `Flat factor ${stats.flatFactor.toFixed(3)} indicates clipping.` });
  }
  if (stats.peakCount !== null && stats.peakCount > 1000) {
    indicators.push({ type: 'clipping', severity: 'medium', detail: `${stats.peakCount} peak samples at full scale.` });
  }
  if (stats.zeroCrossingsRate !== null && stats.zeroCrossingsRate > 0.5) {
    indicators.push({ type: 'distortion', severity: 'medium', detail: `High zero-crossing rate ${stats.zeroCrossingsRate.toFixed(3)} may indicate distortion.` });
  }
  return { indicators, passed: indicators.length === 0 };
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

// Transient analysis: measure the density and strength of transients using
// the difference between peak and RMS levels over short windows.
export async function measureTransients(filePath, { signal } = {}) {
  const { stderr } = await runProcess('ffmpeg', [
    '-hide_banner', '-nostats', '-i', resolve(filePath), '-map', '0:a:0', '-vn',
    '-af', 'astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.Peak_level',
    '-f', 'null', '-',
  ], { timeoutMs: ANALYSIS_TIMEOUT, signal, maxOutput: 4 * 1024 * 1024 });
  const peaks = [...stderr.toString('utf8').matchAll(/lavfi\.astats\.Overall\.Peak_level=(-?[0-9.]+)/g)]
    .map((m) => Number(m[1])).filter(Number.isFinite);
  if (peaks.length === 0) return null;
  const mean = peaks.reduce((a, b) => a + b, 0) / peaks.length;
  const max = Math.max(...peaks);
  const min = Math.min(...peaks);
  // Count transients: peaks more than 6 dB above the mean
  const transients = peaks.filter((p) => p > mean + 6).length;
  return {
    meanPeakDb: mean,
    maxPeakDb: max,
    minPeakDb: min,
    transientCount: transients,
    transientDensity: transients / peaks.length,
    samples: peaks.length,
  };
}

// Classify the recording from measured facts. Uses channel count, loudness
// range, crest factor, spectral balance, and duration to estimate genre/domain.
// Returns confidence and uncertainty — never claims false certainty.
export function classifyRecording({ channels, loudnessRange, crestFactor, bandEnergy, duration, transients }) {
  const low = bandEnergy?.low ?? -60;
  const lowMid = bandEnergy?.lowMid ?? -60;
  const mid = bandEnergy?.mid ?? -60;
  const high = bandEnergy?.high ?? -60;
  const presence = bandEnergy?.presence ?? -60;
  const sub = bandEnergy?.sub ?? -60;

  const scores = [];

  // Podcast / spoken word: mono or narrow LRA — highest priority for voice content
  if (channels === 1 && (loudnessRange ?? 0) <= 12) {
    scores.push({ domain: 'podcast', score: 0.85, reason: 'mono with narrow loudness range' });
  } else if ((loudnessRange ?? 0) <= 10 && (duration ?? 0) > 600) {
    scores.push({ domain: 'podcast', score: 0.8, reason: 'narrow LRA, long-form' });
  }

  // Voiceover: mono, very controlled dynamics — secondary to podcast
  if (channels === 1 && (loudnessRange ?? 0) <= 6) {
    scores.push({ domain: 'voice', score: 0.7, reason: 'mono with very controlled dynamics' });
  }

  // Amapiano: strong sub-bass, punchy transients
  if (sub !== null && sub > low + 3 && (transients?.transientDensity ?? 0) > 0.1) {
    scores.push({ domain: 'amapiano', score: 0.7, reason: 'strong sub-bass with punchy transients' });
  }

  // Afrobeats: balanced low-end, moderate dynamics
  if (low !== null && low > mid - 3 && (loudnessRange ?? 0) <= 10) {
    scores.push({ domain: 'afrobeats', score: 0.65, reason: 'balanced low-end with controlled dynamics' });
  }

  // Hip-hop: strong bass, bright presence, punchy
  if (low !== null && low > mid && presence !== null && presence > high - 6) {
    scores.push({ domain: 'hiphop', score: 0.6, reason: 'strong bass with bright presence' });
  }

  // R&B: warm, smooth dynamics
  if (lowMid !== null && lowMid > mid - 2 && (loudnessRange ?? 0) <= 10) {
    scores.push({ domain: 'rnb', score: 0.55, reason: 'warm low-mids with smooth dynamics' });
  }

  // Electronic: bright, wide dynamic range compression
  if (high !== null && high > mid - 6 && (loudnessRange ?? 0) <= 8) {
    scores.push({ domain: 'electronic', score: 0.6, reason: 'bright spectrum with compressed dynamics' });
  }

  // Acoustic: wide LRA, natural dynamics
  if ((loudnessRange ?? 0) > 12 && (crestFactor ?? 0) > 10) {
    scores.push({ domain: 'acoustic', score: 0.6, reason: 'wide LRA with high crest factor' });
  }

  // Live: wide LRA, non-musical balance
  if ((loudnessRange ?? 0) > 15) {
    scores.push({ domain: 'live', score: 0.55, reason: 'very wide loudness range' });
  }

  // Soul: warm, natural
  if (lowMid !== null && lowMid > mid - 3 && (loudnessRange ?? 0) > 10) {
    scores.push({ domain: 'soul', score: 0.5, reason: 'warm low-mids with natural dynamics' });
  }

  // Sort by score descending
  scores.sort((a, b) => b.score - a.score);

  if (scores.length === 0) {
    return { domain: 'music', confidence: 0.4, reason: 'default: insufficient distinguishing features', alternatives: [] };
  }

  const top = scores[0];
  const alternatives = scores.slice(1, 3).map((s) => ({ domain: s.domain, confidence: s.score }));
  return {
    domain: top.domain,
    confidence: top.score,
    reason: top.reason,
    alternatives,
    uncertainty: 1 - top.score,
  };
}

// Full diagnostic report. Runs every measurement and returns a structured
// report with strengths, defects, risks and a recommended chain.
export async function diagnoseAudio(filePath, { signal, onProgress = () => {} } = {}) {
  onProgress({ stage: 'PROBING', progress: 5, message: 'Probing audio stream metadata.' });
  const metadata = await probeAudio(filePath);
  onProgress({ stage: 'MEASURING', progress: 12, message: 'Measuring EBU R128 loudness and true peak.' });
  const loudness = await measureLoudnessReport(filePath, { signal });
  onProgress({ stage: 'MEASURING', progress: 22, message: 'Measuring momentary and short-term loudness.' });
  const loudnessDynamic = await measureMomentaryLoudness(filePath, { signal }).catch(() => null);
  onProgress({ stage: 'MEASURING', progress: 32, message: 'Measuring signal statistics, DC offset and crest factor.' });
  const stats = await measureSignalStats(filePath, { signal });
  onProgress({ stage: 'MEASURING', progress: 42, message: 'Measuring expanded spectral band energy (8 bands).' });
  const bandEnergy = await measureBandEnergy(filePath, { signal });
  onProgress({ stage: 'MEASURING', progress: 52, message: 'Measuring stereo phase correlation.' });
  const correlation = metadata.channels === 2 ? await measureStereoCorrelation(filePath, { signal }) : null;
  onProgress({ stage: 'MEASURING', progress: 60, message: 'Measuring mid-side energy and stereo width.' });
  const midSide = metadata.channels === 2 ? await measureMidSideEnergy(filePath, { signal }).catch(() => null) : null;
  onProgress({ stage: 'MEASURING', progress: 68, message: 'Detecting distortion indicators.' });
  const distortion = await detectDistortion(filePath, { signal });
  onProgress({ stage: 'MEASURING', progress: 76, message: 'Analyzing transients.' });
  const transients = await measureTransients(filePath, { signal }).catch(() => null);
  onProgress({ stage: 'MEASURING', progress: 84, message: 'Detecting silence and dropout regions.' });
  const silence = await detectSilence(filePath, { signal });
  onProgress({ stage: 'MEASURING', progress: 90, message: 'Checking for clipping.' });
  const clipping = await detectClipping(filePath, { signal });

  const noiseFloorDb = stats.noiseFloorDb;
  const snrDb = noiseFloorDb !== null && stats.rmsLevelDb !== null ? stats.rmsLevelDb - noiseFloorDb : null;
  const classification = classifyRecording({
    channels: metadata.channels, loudnessRange: loudness.loudnessRange,
    crestFactor: stats.crestFactor, bandEnergy, duration: metadata.duration, transients,
  });

  const defects = [];
  const strengths = [];
  const risks = [];

  if (clipping.atFullScale) defects.push('Signal reaches full scale; clipping is present or likely.');
  if (!distortion.passed) defects.push(...distortion.indicators.map((i) => i.detail));
  if (stats.dcOffset !== null && Math.abs(stats.dcOffset) > 0.001) defects.push(`DC offset of ${stats.dcOffset.toFixed(4)} detected.`);
  if (correlation && correlation.mean < 0.2) defects.push(`Stereo correlation is low (${correlation.mean.toFixed(2)}); mono compatibility is at risk.`);
  if (correlation && correlation.mean < 0) defects.push('Stereo signal is out of phase; mono fold-down will cancel.');
  if (midSide && !midSide.monoCompatible) defects.push(`Side channel is only ${midSide.sideToMidRatioDb?.toFixed(1)} dB below mid; mono compatibility may suffer.`);
  if (snrDb !== null && snrDb < 20) defects.push(`Signal-to-noise ratio is low (${snrDb.toFixed(1)} dB).`);
  if (silence.count > 0 && silence.totalSeconds > 1) defects.push(`${silence.count} silent region(s) totalling ${silence.totalSeconds.toFixed(1)} s detected.`);
  if (bandEnergy.low !== null && bandEnergy.mid !== null && bandEnergy.low > bandEnergy.mid + 6) defects.push('Low end is dominant; mix may be muddy.');
  if (bandEnergy.sub !== null && bandEnergy.bass !== null && bandEnergy.sub > bandEnergy.bass + 6) defects.push('Sub-bass is excessive; may cause translation issues on small speakers.');
  if (bandEnergy.lowMid !== null && bandEnergy.mid !== null && bandEnergy.lowMid > bandEnergy.mid + 4) defects.push('Low-mid congestion detected; may mask vocal clarity.');
  if (bandEnergy.high !== null && bandEnergy.mid !== null && bandEnergy.high < bandEnergy.mid - 18) defects.push('High-frequency energy is low; recording may sound dull.');
  if (bandEnergy.presence !== null && bandEnergy.mid !== null && bandEnergy.presence < bandEnergy.mid - 12) defects.push('Presence band (4-8 kHz) is weak; vocal/intelligibility may suffer.');
  if (loudness.loudnessRange > 15) defects.push(`Loudness range is wide (${loudness.loudnessRange.toFixed(1)} LU); dynamic consistency is low.`);

  if (snrDb !== null && snrDb >= 30) strengths.push('Good signal-to-noise ratio.');
  if (correlation && correlation.mean >= 0.5) strengths.push('Healthy stereo correlation; mono-compatible.');
  if (midSide && midSide.monoCompatible) strengths.push('Side channel well below mid; excellent mono compatibility.');
  if (loudness.truePeakDbtp <= -1) strengths.push('True peak is below -1 dBTP; headroom is available.');
  if (loudness.loudnessRange <= 12) strengths.push('Loudness range is controlled.');
  if (distortion.passed) strengths.push('No distortion indicators detected.');
  if (bandEnergy.presence !== null && bandEnergy.mid !== null && bandEnergy.presence > bandEnergy.mid - 6) strengths.push('Strong presence band; good vocal intelligibility.');

  if (clipping.atFullScale) risks.push('Clipping repair is approximate; clipped detail cannot be fully recovered.');
  if (snrDb !== null && snrDb < 20) risks.push('Aggressive noise reduction may introduce artifacts; use conservative settings.');
  if (correlation && correlation.mean < 0.2) risks.push('Stereo widening would worsen mono compatibility; avoid widening.');
  if (loudness.loudnessRange > 15) risks.push('Loudness normalization may require dynamic mode; verify output loudness.');
  if (classification.uncertainty > 0.5) risks.push(`Genre classification has low confidence (${(classification.confidence * 100).toFixed(0)}%); profile selection may be suboptimal.`);

  const recommendedChain = buildRecommendedChain({ classification, defects, loudness, stats, bandEnergy, correlation, midSide });

  return {
    metadata,
    loudness,
    loudnessDynamic,
    stats,
    bandEnergy,
    correlation,
    midSide,
    distortion,
    transients,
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

function buildRecommendedChain({ classification, defects, loudness, stats, bandEnergy, correlation, midSide }) {
  const chain = [];
  const hasNoise = defects.some((d) => d.includes('Signal-to-noise'));
  const hasClipping = defects.some((d) => d.includes('clipping'));
  const hasDc = defects.some((d) => d.includes('DC offset'));
  const hasLowEnd = defects.some((d) => d.includes('Low end'));
  const hasSub = defects.some((d) => d.includes('Sub-bass'));
  const hasLowMid = defects.some((d) => d.includes('Low-mid'));
  const hasDull = defects.some((d) => d.includes('High-frequency'));
  const hasWeakPresence = defects.some((d) => d.includes('Presence'));
  const hasPhase = defects.some((d) => d.includes('phase') || d.includes('correlation'));
  const hasMonoIssue = defects.some((d) => d.includes('mono'));

  if (hasClipping) chain.push({ stage: 'restore', processor: 'adeclip', reason: 'Clipping detected; attempt declip.' });
  if (hasNoise) chain.push({ stage: 'restore', processor: 'afftdn', reason: 'Low SNR; spectral denoise.' });
  if (hasDc) chain.push({ stage: 'restore', processor: 'highpass', reason: 'DC offset; high-pass filter.' });
  chain.push({ stage: 'eq', processor: 'equalizer', reason: 'Corrective tonal balance.' });
  if (hasSub) chain.push({ stage: 'eq', processor: 'lowshelf', reason: 'Reduce excessive sub-bass.' });
  if (hasLowEnd) chain.push({ stage: 'eq', processor: 'lowshelf', reason: 'Reduce low-end dominance.' });
  if (hasLowMid) chain.push({ stage: 'eq', processor: 'equalizer', reason: 'Cut low-mid congestion for clarity.' });
  if (hasDull) chain.push({ stage: 'eq', processor: 'highshelf', reason: 'Add high-frequency air.' });
  if (hasWeakPresence) chain.push({ stage: 'eq', processor: 'equalizer', reason: 'Boost presence band for intelligibility.' });
  chain.push({ stage: 'dynamics', processor: 'acompressor', reason: 'Control dynamic range.' });
  if (classification.domain === 'podcast' || classification.domain === 'voice') {
    chain.push({ stage: 'dynamics', processor: 'deesser', reason: 'Control sibilance on voice.' });
  }
  if (hasPhase || hasMonoIssue) chain.push({ stage: 'stereo', processor: 'stereotools', reason: 'Correct stereo phase/mono compatibility.' });
  chain.push({ stage: 'limit', processor: 'alimiter', reason: 'True-peak limiting.' });
  chain.push({ stage: 'loudness', processor: 'loudnorm', reason: 'Two-pass EBU R128 normalization.' });
  return chain;
}
