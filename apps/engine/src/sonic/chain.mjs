// SONiC DSP chain builder.
// Translates a validated SONiC config + a diagnostic report into an FFmpeg
// filter graph. Every processor is a named, inspectable stage so the
// engineering report can state exactly what ran and why.

import { NOISE_PRESETS } from './profiles.mjs';

const TONE_EQ = {
  warm: { lowShelf: { f: 120, g: 1.5 }, highShelf: { f: 8000, g: -1.5 }, presence: { f: 3000, g: 0.5 } },
  balanced: { lowShelf: { f: 120, g: 0 }, highShelf: { f: 8000, g: 0 }, presence: { f: 3000, g: 1.0 } },
  bright: { lowShelf: { f: 120, g: -1.0 }, highShelf: { f: 8000, g: 2.0 }, presence: { f: 3000, g: 1.5 } },
};

const DYNAMICS = {
  natural: { threshold: -18, ratio: 2.0, attack: 20, release: 250, makeup: 1.5 },
  punchy: { threshold: -20, ratio: 3.0, attack: 8, release: 120, makeup: 2.5 },
  smooth: { threshold: -16, ratio: 1.8, attack: 30, release: 300, makeup: 1.0 },
};

const VOICE_DOMAINS = new Set(['podcast', 'voice', 'broadcast']);

// Build the ordered list of processing stages. Each stage is
// { id, processor, filter, reason } and is included only when justified.
export function buildChain(config, diagnosis = {}) {
  const stages = [];
  const domain = config.domain;
  const isVoice = VOICE_DOMAINS.has(domain);
  const defects = diagnosis.defects ?? [];
  const hasClipping = defects.some((d) => d.includes('clipping'));
  const hasDc = defects.some((d) => d.includes('DC offset'));
  const correlation = diagnosis.correlation?.mean ?? null;

  // --- RESTORATION ---
  if (hasClipping) {
    stages.push({
      id: 'declip', processor: 'adeclip', stage: 'restore',
      filter: 'adeclip=window=55:overlap=75:arorder=8:threshold=10',
      reason: 'Clipping detected in diagnosis; attempt declip before any gain.',
    });
  }
  const noise = NOISE_PRESETS[config.noiseReduction];
  if (noise) {
    stages.push({
      id: 'denoise', processor: 'afftdn', stage: 'restore',
      filter: `afftdn=nr=${noise.nr}:nf=${noise.nf}:tn=${noise.tn}`,
      reason: `Spectral denoise (${config.noiseReduction} preset, ${noise.nr} dB reduction).`,
    });
  }
  if (hasDc || isVoice) {
    stages.push({
      id: 'rumble', processor: 'highpass', stage: 'restore',
      filter: `highpass=f=${isVoice ? 70 : 25}`,
      reason: isVoice ? 'Remove rumble and proximity boom below 70 Hz.' : 'Remove DC offset and sub-sonic rumble.',
    });
  }

  // --- CORRECTIVE EQ ---
  if (isVoice) {
    stages.push({
      id: 'voice-boom', processor: 'lowshelf', stage: 'eq',
      filter: 'lowshelf=f=140:g=-2',
      reason: 'Reduce proximity boom on voice.',
    });
    stages.push({
      id: 'voice-presence', processor: 'equalizer', stage: 'eq',
      filter: 'equalizer=f=3000:t=q:w=1.4:g=1.5',
      reason: 'Add presence and intelligibility at 3 kHz.',
    });
  } else {
    const tone = TONE_EQ[config.tone];
    if (tone.lowShelf.g !== 0) {
      stages.push({
        id: 'tone-low', processor: 'lowshelf', stage: 'eq',
        filter: `lowshelf=f=${tone.lowShelf.f}:g=${tone.lowShelf.g}`,
        reason: `Tonal balance (${config.tone}): low shelf ${tone.lowShelf.g} dB at ${tone.lowShelf.f} Hz.`,
      });
    }
    if (tone.presence.g !== 0) {
      stages.push({
        id: 'tone-presence', processor: 'equalizer', stage: 'eq',
        filter: `equalizer=f=${tone.presence.f}:t=q:w=1.4:g=${tone.presence.g}`,
        reason: `Tonal balance (${config.tone}): presence ${tone.presence.g} dB at ${tone.presence.f} Hz.`,
      });
    }
    if (tone.highShelf.g !== 0) {
      stages.push({
        id: 'tone-high', processor: 'highshelf', stage: 'eq',
        filter: `highshelf=f=${tone.highShelf.f}:g=${tone.highShelf.g}`,
        reason: `Tonal balance (${config.tone}): high shelf ${tone.highShelf.g} dB at ${tone.highShelf.f} Hz.`,
      });
    }
  }

  // --- DYNAMICS ---
  const dyn = DYNAMICS[config.dynamics];
  stages.push({
    id: 'compressor', processor: 'acompressor', stage: 'dynamics',
    filter: `acompressor=threshold=${dyn.threshold}dB:ratio=${dyn.ratio}:attack=${dyn.attack}:release=${dyn.release}:makeup=${dyn.makeup}`,
    reason: `Dynamic control (${config.dynamics}): ${dyn.ratio}:1 at ${dyn.threshold} dB.`,
  });
  if (isVoice) {
    stages.push({
      id: 'deesser', processor: 'deesser', stage: 'dynamics',
      filter: 'deesser=i=0.4:m=0.5:f=0.5',
      reason: 'Control sibilance on voice.',
    });
  }

  // --- STEREO ---
  if (domain === 'music' || domain === 'live') {
    if (correlation !== null && correlation >= 0.3) {
      const sideLevel = config.tone === 'bright' ? 1.15 : 1.05;
      stages.push({
        id: 'stereo-width', processor: 'stereotools', stage: 'stereo',
        filter: `stereotools=mode=lr>ms:slev=${sideLevel}`,
        reason: `Gentle mid-side width (side ${sideLevel}x); correlation ${correlation.toFixed(2)} is healthy.`,
      });
    }
  }

  return stages;
}

// Compose the stage filters into a single -af string. Loudness normalization
// and limiting are appended by the mastering runner because they depend on
// the two-pass measurement.
export function composeFilter(stages) {
  return stages.map((stage) => stage.filter).join(',');
}

// The loudness + limiter tail. `measurement` is the first-pass report of the
// processed signal (so the linear gain is exact).
export function buildLoudnessTail(config, measurement) {
  const limiterAmplitude = 10 ** (config.truePeakCeiling / 20);
  const loudness = [
    `loudnorm=I=${config.targetLufs}:TP=${config.truePeakCeiling}:LRA=${config.loudnessRange}`,
    `measured_I=${measurement.integratedLufs}`,
    `measured_TP=${measurement.truePeakDbtp}`,
    `measured_LRA=${measurement.loudnessRange}`,
    `measured_thresh=${measurement.thresholdLufs}`,
    `offset=${measurement.targetOffset}`,
    'linear=true',
  ].join(':');
  return [
    { id: 'loudness', processor: 'loudnorm', stage: 'loudness', filter: loudness, reason: `Two-pass EBU R128 normalization to ${config.targetLufs} LUFS.` },
    { id: 'limiter', processor: 'alimiter', stage: 'limit', filter: `alimiter=limit=${limiterAmplitude.toFixed(4)}:level=false:attack=5:release=80`, reason: `True-peak ceiling ${config.truePeakCeiling} dBTP.` },
  ];
}
