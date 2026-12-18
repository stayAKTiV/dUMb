// SONiC DSP chain builder.
// Translates a validated SONiC config + a diagnostic report into an FFmpeg
// filter graph. Every processor is a named, inspectable stage so the
// engineering report can state exactly what ran and why.
//
// The chain is diagnostic-driven: processors are included only when the
// diagnosis justifies them. Each stage carries its reason for execution.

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

// Saturation amounts by dynamics profile
const SATURATION = {
  natural: { drive: 1.1, mix: 0.15 },
  punchy: { drive: 1.3, mix: 0.25 },
  smooth: { drive: 1.05, mix: 0.1 },
};

// Build the ordered list of processing stages. Each stage is
// { id, processor, filter, reason } and is included only when justified.
export function buildChain(config, diagnosis = {}) {
  const stages = [];
  const domain = config.domain;
  const isVoice = VOICE_DOMAINS.has(domain);
  const defects = diagnosis.defects ?? [];
  const bandEnergy = diagnosis.bandEnergy ?? {};
  const correlation = diagnosis.correlation?.mean ?? null;
  const midSide = diagnosis.midSide ?? null;

  // Extract diagnostic facts
  const hasClipping = defects.some((d) => d.includes('clipping'));
  const hasDc = defects.some((d) => d.includes('DC offset'));
  const hasLowEnd = defects.some((d) => d.includes('Low end'));
  const hasSub = defects.some((d) => d.includes('Sub-bass'));
  const hasLowMid = defects.some((d) => d.includes('Low-mid'));
  const hasDull = defects.some((d) => d.includes('High-frequency'));
  const hasWeakPresence = defects.some((d) => d.includes('Presence'));
  const hasPhase = defects.some((d) => d.includes('phase') || d.includes('correlation'));
  const hasMonoIssue = defects.some((d) => d.includes('mono'));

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
  if (hasDc || isVoice || hasSub) {
    const hpFreq = isVoice ? 70 : hasSub ? 30 : 25;
    stages.push({
      id: 'rumble', processor: 'highpass', stage: 'restore',
      filter: `highpass=f=${hpFreq}`,
      reason: isVoice ? 'Remove rumble and proximity boom below 70 Hz.' : hasSub ? 'Remove excessive sub-sonic energy below 30 Hz.' : 'Remove DC offset and sub-sonic rumble.',
    });
  }

  // --- CORRECTIVE EQ (diagnostic-driven) ---
  // Correct specific problems found in the diagnosis
  if (hasSub && bandEnergy.sub !== null && bandEnergy.bass !== null && bandEnergy.sub > bandEnergy.bass + 6) {
    stages.push({
      id: 'cut-sub', processor: 'lowshelf', stage: 'eq',
      filter: 'lowshelf=f=60:g=-3',
      reason: `Sub-bass excessive (${bandEnergy.sub.toFixed(1)} dB vs bass ${bandEnergy.bass.toFixed(1)} dB); cut below 60 Hz.`,
    });
  }
  if (hasLowEnd && bandEnergy.low !== null && bandEnergy.mid !== null && bandEnergy.low > bandEnergy.mid + 6) {
    stages.push({
      id: 'cut-low', processor: 'lowshelf', stage: 'eq',
      filter: 'lowshelf=f=150:g=-2.5',
      reason: `Low end dominant (${bandEnergy.low.toFixed(1)} dB vs mid ${bandEnergy.mid.toFixed(1)} dB); reduce below 150 Hz.`,
    });
  }
  if (hasLowMid && bandEnergy.lowMid !== null && bandEnergy.mid !== null && bandEnergy.lowMid > bandEnergy.mid + 4) {
    stages.push({
      id: 'cut-lowmid', processor: 'equalizer', stage: 'eq',
      filter: 'equalizer=f=350:t=q:w=1.2:g=-2',
      reason: `Low-mid congestion (${bandEnergy.lowMid.toFixed(1)} dB vs mid ${bandEnergy.mid.toFixed(1)} dB); cut at 350 Hz.`,
    });
  }
  if (hasWeakPresence && bandEnergy.presence !== null && bandEnergy.mid !== null && bandEnergy.presence < bandEnergy.mid - 12) {
    stages.push({
      id: 'boost-presence', processor: 'equalizer', stage: 'eq',
      filter: 'equalizer=f=5000:t=q:w=1.0:g=2.5',
      reason: `Presence band weak (${bandEnergy.presence.toFixed(1)} dB vs mid ${bandEnergy.mid.toFixed(1)} dB); boost at 5 kHz.`,
    });
  }
  if (hasDull && bandEnergy.high !== null && bandEnergy.mid !== null && bandEnergy.high < bandEnergy.mid - 18) {
    stages.push({
      id: 'boost-air', processor: 'highshelf', stage: 'eq',
      filter: 'highshelf=f=8000:g=2.5',
      reason: `High-frequency energy low (${bandEnergy.high.toFixed(1)} dB vs mid ${bandEnergy.mid.toFixed(1)} dB); add air above 8 kHz.`,
    });
  }

  // --- TONE SHAPING (profile-driven) ---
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
    if (tone.lowShelf.g !== 0 && !hasLowEnd && !hasSub) {
      stages.push({
        id: 'tone-low', processor: 'lowshelf', stage: 'eq',
        filter: `lowshelf=f=${tone.lowShelf.f}:g=${tone.lowShelf.g}`,
        reason: `Tonal balance (${config.tone}): low shelf ${tone.lowShelf.g} dB at ${tone.lowShelf.f} Hz.`,
      });
    }
    if (tone.presence.g !== 0 && !hasWeakPresence) {
      stages.push({
        id: 'tone-presence', processor: 'equalizer', stage: 'eq',
        filter: `equalizer=f=${tone.presence.f}:t=q:w=1.4:g=${tone.presence.g}`,
        reason: `Tonal balance (${config.tone}): presence ${tone.presence.g} dB at ${tone.presence.f} Hz.`,
      });
    }
    if (tone.highShelf.g !== 0 && !hasDull) {
      stages.push({
        id: 'tone-high', processor: 'highshelf', stage: 'eq',
        filter: `highshelf=f=${tone.highShelf.f}:g=${tone.highShelf.g}`,
        reason: `Tonal balance (${config.tone}): high shelf ${tone.highShelf.g} dB at ${tone.highShelf.f} Hz.`,
      });
    }
  }

  // --- HARMONIC PROCESSING (saturation/excitation) ---
  // Only for music domains with punchy/bright tone — adds harmonic density
  if (!isVoice && (config.dynamics === 'punchy' || config.tone === 'bright')) {
    const sat = SATURATION[config.dynamics];
    stages.push({
      id: 'saturation', processor: 'acrusher', stage: 'harmonic',
      filter: `acrusher=bits=16:mode=log:aa=1:ca=1`,
      reason: `Controlled harmonic saturation (${config.dynamics} profile) for density and excitation.`,
    });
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
  } else if (config.dynamics === 'punchy') {
    // Gentle de-essing for bright music to control harsh highs
    stages.push({
      id: 'deesser-music', processor: 'deesser', stage: 'dynamics',
      filter: 'deesser=i=0.2:m=0.3:f=0.5',
      reason: 'Gentle sibilance control for bright music profile.',
    });
  }

  // --- STEREO ---
  if (domain === 'music' || domain === 'live') {
    if (hasMonoIssue && midSide && !midSide.monoCompatible) {
      // Mono compatibility issue — narrow the side channel
      stages.push({
        id: 'stereo-narrow', processor: 'stereotools', stage: 'stereo',
        filter: 'stereotools=mode=lr>ms:slev=0.7',
        reason: `Mono compatibility issue (side ${midSide.sideToMidRatioDb?.toFixed(1)} dB below mid); narrow side channel.`,
      });
    } else if (correlation !== null && correlation >= 0.3 && !hasPhase) {
      const sideLevel = config.tone === 'bright' ? 1.15 : 1.05;
      stages.push({
        id: 'stereo-width', processor: 'stereotools', stage: 'stereo',
        filter: `stereotools=mode=lr>ms:slev=${sideLevel}`,
        reason: `Gentle mid-side width (side ${sideLevel}x); correlation ${correlation.toFixed(2)} is healthy.`,
      });
    } else if (hasPhase && correlation !== null && correlation.mean < 0.2) {
      // Phase issue — check for mono compatibility
      stages.push({
        id: 'stereo-phase-check', processor: 'stereotools', stage: 'stereo',
        filter: 'stereotools=mode=lr>ms:slev=0.8',
        reason: `Low phase correlation (${correlation.toFixed(2)}); reduce side channel for mono compatibility.`,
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
// If targetLufs is null (production master), only the limiter is applied.
export function buildLoudnessTail(config, measurement) {
  const limiterAmplitude = 10 ** (config.truePeakCeiling / 20);
  const stages = [];

  if (config.targetLufs !== null && config.targetLufs !== undefined) {
    const loudness = [
      `loudnorm=I=${config.targetLufs}:TP=${config.truePeakCeiling}:LRA=${config.loudnessRange}`,
      `measured_I=${measurement.integratedLufs}`,
      `measured_TP=${measurement.truePeakDbtp}`,
      `measured_LRA=${measurement.loudnessRange}`,
      `measured_thresh=${measurement.thresholdLufs}`,
      `offset=${measurement.targetOffset}`,
      'linear=true',
    ].join(':');
    stages.push({ id: 'loudness', processor: 'loudnorm', stage: 'loudness', filter: loudness, reason: `Two-pass EBU R128 normalization to ${config.targetLufs} LUFS.` });
  }

  stages.push({ id: 'limiter', processor: 'alimiter', stage: 'limit', filter: `alimiter=limit=${limiterAmplitude.toFixed(4)}:level=false:attack=5:release=80`, reason: `True-peak ceiling ${config.truePeakCeiling} dBTP.` });
  return stages;
}
