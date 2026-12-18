// SONiC domain profiles — the engineering intent for each delivery destination.
// These are starting references, not universal mandatory targets. Every value is
// overridable per request; the director records the resolved config with the job.

export const SONIC_PROFILES = Object.freeze({
  music_streaming: {
    label: 'Music — streaming master',
    domain: 'music',
    targetLufs: -14,
    truePeakCeiling: -1.0,
    loudnessRange: 9,
    tone: 'balanced',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
  },
  music_loud: {
    label: 'Music — loud / club master',
    domain: 'music',
    targetLufs: -9,
    truePeakCeiling: -0.3,
    loudnessRange: 6,
    tone: 'bright',
    dynamics: 'punchy',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
  },
  podcast_stereo: {
    label: 'Podcast — stereo',
    domain: 'podcast',
    targetLufs: -16,
    truePeakCeiling: -1.5,
    loudnessRange: 11,
    tone: 'warm',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'limit'],
  },
  podcast_mono: {
    label: 'Podcast — mono voice',
    domain: 'podcast',
    targetLufs: -19,
    truePeakCeiling: -1.5,
    loudnessRange: 11,
    tone: 'warm',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'limit'],
  },
  broadcast: {
    label: 'Broadcast — EBU R128 programme',
    domain: 'broadcast',
    targetLufs: -23,
    truePeakCeiling: -1.0,
    loudnessRange: 15,
    tone: 'balanced',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'limit'],
  },
  voiceover: {
    label: 'Voiceover — narration / audiobook',
    domain: 'voice',
    targetLufs: -18,
    truePeakCeiling: -1.5,
    loudnessRange: 8,
    tone: 'warm',
    dynamics: 'smooth',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'limit'],
  },
  live: {
    label: 'Live recording — concert / field',
    domain: 'live',
    targetLufs: -16,
    truePeakCeiling: -1.0,
    loudnessRange: 12,
    tone: 'balanced',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
  },
  restoration: {
    label: 'Restoration — archival / damaged source',
    domain: 'restoration',
    targetLufs: -18,
    truePeakCeiling: -1.5,
    loudnessRange: 12,
    tone: 'balanced',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'limit'],
  },
});

export const SONIC_TONES = Object.freeze(['warm', 'balanced', 'bright']);
export const SONIC_DYNAMICS = Object.freeze(['natural', 'punchy', 'smooth']);
export const SONIC_NOISE_MODES = Object.freeze(['off', 'conservative', 'standard', 'strong']);

const LIMITS = {
  targetLufs: { min: -30, max: -6 },
  truePeakCeiling: { min: -9, max: 0 },
  loudnessRange: { min: 1, max: 25 },
};

function clampNumber(value, { min, max }, label) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${label} must be a finite number`);
  if (number < min || number > max) throw new Error(`${label} must be between ${min} and ${max}`);
  return number;
}

export function validateSonicConfig(input = {}) {
  const profileName = input.profile ?? 'podcast_stereo';
  const base = SONIC_PROFILES[profileName];
  if (!base) {
    throw new Error(`Unknown SONiC profile: ${profileName}. Available: ${Object.keys(SONIC_PROFILES).join(', ')}`);
  }
  const tone = input.tone ?? base.tone;
  if (!SONIC_TONES.includes(tone)) throw new Error(`tone must be one of: ${SONIC_TONES.join(', ')}`);
  const dynamics = input.dynamics ?? base.dynamics;
  if (!SONIC_DYNAMICS.includes(dynamics)) throw new Error(`dynamics must be one of: ${SONIC_DYNAMICS.join(', ')}`);
  const noiseReduction = input.noiseReduction ?? 'standard';
  if (!SONIC_NOISE_MODES.includes(noiseReduction)) {
    throw new Error(`noiseReduction must be one of: ${SONIC_NOISE_MODES.join(', ')}`);
  }
  return {
    profile: profileName,
    domain: base.domain,
    targetLufs: clampNumber(input.targetLufs ?? base.targetLufs, LIMITS.targetLufs, 'targetLufs'),
    truePeakCeiling: clampNumber(input.truePeakCeiling ?? base.truePeakCeiling, LIMITS.truePeakCeiling, 'truePeakCeiling'),
    loudnessRange: clampNumber(input.loudnessRange ?? base.loudnessRange, LIMITS.loudnessRange, 'loudnessRange'),
    tone,
    dynamics,
    noiseReduction,
    chain: [...base.chain],
  };
}

// Noise-reduction strength presets. `nr` is the afftdn reduction in dB; `nf` is
// the estimated noise floor. Conservative keeps more room tone; strong removes more.
export const NOISE_PRESETS = Object.freeze({
  off: null,
  conservative: { nr: 6, nf: -55, tn: 1 },
  standard: { nr: 12, nf: -50, tn: 1 },
  strong: { nr: 20, nf: -45, tn: 1 },
});
