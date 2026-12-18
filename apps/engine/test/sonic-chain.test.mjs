// Chain builder tests — diagnostic-driven EQ, saturation, stereo processing.
// These tests do NOT require FFmpeg — they test the chain construction logic.

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChain, composeFilter, buildLoudnessTail } from '../src/sonic/chain.mjs';
import { validateSonicConfig } from '../src/sonic/profiles.mjs';

// Helper: create a minimal diagnosis object
function createDiagnosis(overrides = {}) {
  return {
    defects: [],
    bandEnergy: {
      sub: -50, bass: -20, lowMid: -25, midLow: -22, mid: -20,
      midHigh: -24, presence: -28, air: -35,
      low: -22, mid: -20, high: -30,
    },
    correlation: { mean: 0.7, min: 0.5, samples: 100 },
    midSide: { midDb: -20, sideDb: -30, sideToMidRatioDb: -10, stereoWidth: 0, monoCompatible: true },
    ...overrides,
  };
}

test('Chain: includes denoise when noise reduction is enabled', () => {
  const config = validateSonicConfig({ profile: 'music_streaming', noiseReduction: 'standard' });
  const stages = buildChain(config, createDiagnosis());
  const denoise = stages.find((s) => s.processor === 'afftdn');
  assert.ok(denoise, 'Should include afftdn denoise stage');
  assert.ok(denoise.reason.includes('denoise'), 'Denoise stage should have reason');
});

test('Chain: excludes denoise when noise reduction is off', () => {
  const config = validateSonicConfig({ profile: 'music_streaming', noiseReduction: 'off' });
  const stages = buildChain(config, createDiagnosis());
  const denoise = stages.find((s) => s.processor === 'afftdn');
  assert.equal(denoise, undefined, 'Should not include afftdn when noise reduction is off');
});

test('Chain: includes declip when clipping is detected', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const diagnosis = createDiagnosis({ defects: ['Signal reaches full scale; clipping is present or likely.'] });
  const stages = buildChain(config, diagnosis);
  const declip = stages.find((s) => s.processor === 'adeclip');
  assert.ok(declip, 'Should include adeclip when clipping detected');
});

test('Chain: includes highpass for DC offset', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const diagnosis = createDiagnosis({ defects: ['DC offset of 0.002 detected.'] });
  const stages = buildChain(config, diagnosis);
  const highpass = stages.find((s) => s.processor === 'highpass');
  assert.ok(highpass, 'Should include highpass for DC offset');
});

test('Chain: includes highpass for voice domain', () => {
  const config = validateSonicConfig({ profile: 'podcast_stereo' });
  const stages = buildChain(config, createDiagnosis());
  const highpass = stages.find((s) => s.processor === 'highpass');
  assert.ok(highpass, 'Voice domain should include highpass');
  assert.ok(highpass.filter.includes('70'), 'Voice highpass should be at 70 Hz');
});

test('Chain: diagnostic-driven sub-bass cut', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const diagnosis = createDiagnosis({
    defects: ['Sub-bass is excessive; may cause translation issues on small speakers.'],
    bandEnergy: { ...createDiagnosis().bandEnergy, sub: -30, bass: -40 },
  });
  const stages = buildChain(config, diagnosis);
  const cutSub = stages.find((s) => s.id === 'cut-sub');
  assert.ok(cutSub, 'Should include sub-bass cut when sub is excessive');
  assert.ok(cutSub.filter.includes('lowshelf'), 'Sub cut should use lowshelf');
});

test('Chain: diagnostic-driven low-mid congestion cut', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const diagnosis = createDiagnosis({
    defects: ['Low-mid congestion detected; may mask vocal clarity.'],
    bandEnergy: { ...createDiagnosis().bandEnergy, lowMid: -18, mid: -25 },
  });
  const stages = buildChain(config, diagnosis);
  const cutLowMid = stages.find((s) => s.id === 'cut-lowmid');
  assert.ok(cutLowMid, 'Should include low-mid cut when congested');
  assert.ok(cutLowMid.filter.includes('equalizer'), 'Low-mid cut should use equalizer');
});

test('Chain: diagnostic-driven presence boost', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const diagnosis = createDiagnosis({
    defects: ['Presence band (4-8 kHz) is weak; vocal/intelligibility may suffer.'],
    bandEnergy: { ...createDiagnosis().bandEnergy, presence: -40, mid: -25 },
  });
  const stages = buildChain(config, diagnosis);
  const boostPresence = stages.find((s) => s.id === 'boost-presence');
  assert.ok(boostPresence, 'Should include presence boost when weak');
  assert.ok(boostPresence.filter.includes('equalizer'), 'Presence boost should use equalizer');
});

test('Chain: diagnostic-driven air boost', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const diagnosis = createDiagnosis({
    defects: ['High-frequency energy is low; recording may sound dull.'],
    bandEnergy: { ...createDiagnosis().bandEnergy, high: -50, mid: -25 },
  });
  const stages = buildChain(config, diagnosis);
  const boostAir = stages.find((s) => s.id === 'boost-air');
  assert.ok(boostAir, 'Should include air boost when highs are low');
  assert.ok(boostAir.filter.includes('highshelf'), 'Air boost should use highshelf');
});

test('Chain: includes saturation for punchy dynamics', () => {
  const config = validateSonicConfig({ profile: 'music_streaming', dynamics: 'punchy' });
  const stages = buildChain(config, createDiagnosis());
  const saturation = stages.find((s) => s.processor === 'acrusher');
  assert.ok(saturation, 'Punchy dynamics should include saturation');
});

test('Chain: excludes saturation for natural dynamics', () => {
  const config = validateSonicConfig({ profile: 'music_streaming', dynamics: 'natural' });
  const stages = buildChain(config, createDiagnosis());
  const saturation = stages.find((s) => s.processor === 'acrusher');
  assert.equal(saturation, undefined, 'Natural dynamics should not include saturation');
});

test('Chain: includes deesser for voice domain', () => {
  const config = validateSonicConfig({ profile: 'podcast_stereo' });
  const stages = buildChain(config, createDiagnosis());
  const deesser = stages.find((s) => s.processor === 'deesser');
  assert.ok(deesser, 'Voice domain should include deesser');
});

test('Chain: includes music deesser for punchy bright profiles', () => {
  const config = validateSonicConfig({ profile: 'music_streaming', dynamics: 'punchy', tone: 'bright' });
  const stages = buildChain(config, createDiagnosis());
  const deesser = stages.find((s) => s.id === 'deesser-music');
  assert.ok(deesser, 'Punchy bright music should include gentle deesser');
});

test('Chain: stereo narrowing for mono compatibility issues', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const diagnosis = createDiagnosis({
    defects: ['Side channel is only -2.0 dB below mid; mono compatibility may suffer.'],
    midSide: { midDb: -20, sideDb: -18, sideToMidRatioDb: -2, stereoWidth: 180, monoCompatible: false },
  });
  const stages = buildChain(config, diagnosis);
  const narrow = stages.find((s) => s.id === 'stereo-narrow');
  assert.ok(narrow, 'Should narrow stereo when mono compatibility is poor');
});

test('Chain: stereo width for healthy correlation', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const diagnosis = createDiagnosis({
    correlation: { mean: 0.7, min: 0.5, samples: 100 },
  });
  const stages = buildChain(config, diagnosis);
  const width = stages.find((s) => s.id === 'stereo-width');
  assert.ok(width, 'Should widen stereo when correlation is healthy');
});

test('Chain: every stage has id, processor, filter, and reason', () => {
  const config = validateSonicConfig({ profile: 'afrobeats' });
  const stages = buildChain(config, createDiagnosis());
  for (const stage of stages) {
    assert.ok(stage.id, `Stage missing id: ${JSON.stringify(stage)}`);
    assert.ok(stage.processor, `Stage ${stage.id} missing processor`);
    assert.ok(stage.filter, `Stage ${stage.id} missing filter`);
    assert.ok(stage.reason, `Stage ${stage.id} missing reason`);
  }
});

test('Chain: composeFilter joins all stage filters', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const stages = buildChain(config, createDiagnosis());
  const composed = composeFilter(stages);
  for (const stage of stages) {
    assert.ok(composed.includes(stage.filter), `Composed filter missing stage ${stage.id}`);
  }
});

test('Loudness tail: includes loudnorm when targetLufs is set', () => {
  const config = validateSonicConfig({ profile: 'music_streaming' });
  const measurement = { integratedLufs: -18, truePeakDbtp: -3, loudnessRange: 10, thresholdLufs: -28, targetOffset: 0 };
  const tail = buildLoudnessTail(config, measurement);
  const loudnorm = tail.find((s) => s.processor === 'loudnorm');
  assert.ok(loudnorm, 'Should include loudnorm when targetLufs is set');
  const limiter = tail.find((s) => s.processor === 'alimiter');
  assert.ok(limiter, 'Should include alimiter');
});

test('Loudness tail: excludes loudnorm when targetLufs is null', () => {
  const config = { ...validateSonicConfig({ profile: 'music_streaming' }), targetLufs: null };
  const measurement = { integratedLufs: -18, truePeakDbtp: -3, loudnessRange: 10, thresholdLufs: -28, targetOffset: 0 };
  const tail = buildLoudnessTail(config, measurement);
  const loudnorm = tail.find((s) => s.processor === 'loudnorm');
  assert.equal(loudnorm, undefined, 'Should not include loudnorm when targetLufs is null');
  const limiter = tail.find((s) => s.processor === 'alimiter');
  assert.ok(limiter, 'Should still include alimiter');
});
