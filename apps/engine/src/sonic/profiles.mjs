// SONiC domain profiles — the engineering intent for each delivery destination.
// These are starting references, not universal mandatory targets. Every value is
// overridable per request; the director records the resolved config with the job.

// ---------------------------------------------------------------------------
// GENRE PROFILES — intelligent starting points for African music and global genres
// Each profile includes recommended tonal balance, dynamics approach, and
// processing chain hints. These are starting points, not fixed recipes.
// ---------------------------------------------------------------------------

export const GENRE_PROFILES = Object.freeze({
  afrobeats: {
    label: 'Afrobeats',
    domain: 'music',
    targetLufs: -14,
    truePeakCeiling: -1.0,
    loudnessRange: 8,
    tone: 'warm',
    dynamics: 'punchy',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Warm low-end, punchy drums, balanced mids. Gentle presence boost at 3 kHz for vocal clarity.',
  },
  afropop: {
    label: 'Afropop',
    domain: 'music',
    targetLufs: -14,
    truePeakCeiling: -1.0,
    loudnessRange: 9,
    tone: 'balanced',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Balanced tonal spectrum, natural dynamics. Wide stereo image with stable center.',
  },
  amapiano: {
    label: 'Amapiano',
    domain: 'music',
    targetLufs: -13,
    truePeakCeiling: -1.0,
    loudnessRange: 7,
    tone: 'warm',
    dynamics: 'punchy',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Deep sub-bass, punchy log drums. Controlled low-mid to avoid congestion. Strong stereo width.',
  },
  'afro-fusion': {
    label: 'Afro-fusion',
    domain: 'music',
    targetLufs: -14,
    truePeakCeiling: -1.0,
    loudnessRange: 10,
    tone: 'balanced',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Hybrid of African and global elements. Balanced spectrum, natural dynamics.',
  },
  hiphop: {
    label: 'Hip-hop / Rap',
    domain: 'music',
    targetLufs: -13,
    truePeakCeiling: -1.0,
    loudnessRange: 7,
    tone: 'bright',
    dynamics: 'punchy',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Strong low-end, punchy transients, bright presence for vocal intelligibility. Controlled highs.',
  },
  rnb: {
    label: 'R&B',
    domain: 'music',
    targetLufs: -14,
    truePeakCeiling: -1.0,
    loudnessRange: 9,
    tone: 'warm',
    dynamics: 'smooth',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Warm low-mids, smooth dynamics, gentle high-end. Vocal presence at 3 kHz.',
  },
  soul: {
    label: 'Soul',
    domain: 'music',
    targetLufs: -15,
    truePeakCeiling: -1.5,
    loudnessRange: 11,
    tone: 'warm',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Warm, organic tonal balance. Natural dynamics preservation. Wide but mono-compatible stereo.',
  },
  acoustic: {
    label: 'Acoustic',
    domain: 'music',
    targetLufs: -16,
    truePeakCeiling: -1.5,
    loudnessRange: 12,
    tone: 'warm',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Organic tonal balance, wide dynamic range. Minimal compression. Natural stereo image.',
  },
  electronic: {
    label: 'Electronic / Dance',
    domain: 'music',
    targetLufs: -12,
    truePeakCeiling: -1.0,
    loudnessRange: 6,
    tone: 'bright',
    dynamics: 'punchy',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Bright high-end, punchy transients, wide stereo. Controlled dynamics for club playback.',
  },
  live_performance: {
    label: 'Live Performance',
    domain: 'live',
    targetLufs: -16,
    truePeakCeiling: -1.0,
    loudnessRange: 12,
    tone: 'balanced',
    dynamics: 'natural',
    chain: ['restore', 'eq', 'dynamics', 'tone', 'stereo', 'limit'],
    notes: 'Natural dynamics, wide stereo, balanced spectrum. Preserve room ambience.',
  },
});

// ---------------------------------------------------------------------------
// DELIVERY PROFILES — target specifications for different distribution formats
// ---------------------------------------------------------------------------

export const DELIVERY_PROFILES = Object.freeze({
  production_master: {
    label: 'Production Master',
    format: 'WAV',
    codec: 'pcm_s24le',
    sampleRate: 48000,
    bitDepth: 24,
    targetLufs: null, // No loudness target — preserve source dynamics
    truePeakCeiling: -1.0,
    description: 'Uncompressed 24-bit/48kHz WAV. Highest quality archival master. No loudness normalization.',
  },
  streaming_master: {
    label: 'Streaming Master',
    format: 'WAV',
    codec: 'pcm_s24le',
    sampleRate: 48000,
    bitDepth: 24,
    targetLufs: -14,
    truePeakCeiling: -1.0,
    loudnessRange: 9,
    description: 'EBU R128 normalized to -14 LUFS, -1 dBTP ceiling. Optimized for Spotify, Apple Music, YouTube.',
  },
  loud_club_master: {
    label: 'Loud / Club Master',
    format: 'WAV',
    codec: 'pcm_s24le',
    sampleRate: 48000,
    bitDepth: 24,
    targetLufs: -9,
    truePeakCeiling: -0.3,
    loudnessRange: 6,
    description: 'Loud master for club/DJ playback. -9 LUFS, -0.3 dBTP. Reduced dynamic range for impact.',
  },
  broadcast_master: {
    label: 'Broadcast Master',
    format: 'WAV',
    codec: 'pcm_s24le',
    sampleRate: 48000,
    bitDepth: 24,
    targetLufs: -23,
    truePeakCeiling: -1.0,
    loudnessRange: 15,
    description: 'EBU R128 broadcast standard. -23 LUFS, -1 dBTP. For TV/radio distribution.',
  },
  listening_copy: {
    label: 'Listening Copy',
    format: 'MP3',
    codec: 'libmp3lame',
    sampleRate: 48000,
    bitrate: 192,
    targetLufs: -14,
    truePeakCeiling: -1.0,
    description: '192 kbps MP3 listening copy. Convenient for preview and sharing.',
  },
});

// ---------------------------------------------------------------------------
// LEGACY PROFILES — existing profiles preserved for backward compatibility
// ---------------------------------------------------------------------------

export const SONIC_PROFILES = Object.freeze({
  ...GENRE_PROFILES,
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

// Validate a delivery profile selection.
export function validateDeliveryProfile(input = {}) {
  const profileName = input.delivery ?? 'streaming_master';
  const base = DELIVERY_PROFILES[profileName];
  if (!base) {
    throw new Error(`Unknown delivery profile: ${profileName}. Available: ${Object.keys(DELIVERY_PROFILES).join(', ')}`);
  }
  return { ...base, profile: profileName };
}

// Noise-reduction strength presets. `nr` is the afftdn reduction in dB; `nf` is
// the estimated noise floor. Conservative keeps more room tone; strong removes more.
export const NOISE_PRESETS = Object.freeze({
  off: null,
  conservative: { nr: 6, nf: -60, tn: 0 },
  standard: { nr: 12, nf: -60, tn: 0 },
  strong: { nr: 20, nf: -55, tn: 0 },
});
