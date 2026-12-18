// RMQI quality engine tests.
// Tests the scoring model with synthetic measurement data.
// These tests do NOT require FFmpeg — they test the scoring logic directly.

import test from 'node:test';
import assert from 'node:assert/strict';
import { computeRMQI } from '../src/sonic/rmqi.mjs';

// Helper: create a minimal valid analysis object
function createAnalysis(overrides = {}) {
  return {
    loudness: {
      integratedLufs: -14,
      truePeakDbtp: -1.5,
      loudnessRange: 9,
      thresholdLufs: -24,
      targetOffset: 0,
    },
    stats: {
      peakLevelDb: -1.0,
      rmsLevelDb: -18,
      dcOffset: 0.0001,
      crestFactor: 12,
      flatFactor: 0.1,
      peakCount: 10,
      noiseFloorDb: -60,
      dynamicRangeDb: 18,
      zeroCrossingsRate: 0.1,
    },
    bandEnergy: {
      sub: -50, bass: -20, lowMid: -25, midLow: -22, mid: -20,
      midHigh: -24, presence: -28, air: -35,
      low: -22, mid: -20, high: -30,
    },
    correlation: { mean: 0.7, min: 0.5, samples: 100 },
    midSide: { midDb: -20, sideDb: -30, sideToMidRatioDb: -10, stereoWidth: 0, monoCompatible: true },
    distortion: { indicators: [], passed: true },
    transients: { meanPeakDb: -5, maxPeakDb: -1, minPeakDb: -20, transientCount: 10, transientDensity: 0.1, samples: 100 },
    clipping: { maxVolumeDb: -1.0, meanVolumeDb: -18, atFullScale: false },
    snrDb: 42,
    ...overrides,
  };
}

test('RMQI: excellent audio scores high overall', () => {
  const analysis = createAnalysis();
  const rmqi = computeRMQI(analysis);
  assert.ok(rmqi.overallScore >= 80, `Expected score >= 80, got ${rmqi.overallScore}`);
  assert.equal(rmqi.qcDecision, 'PASS');
  assert.ok(rmqi.overallConfidence >= 0.7, `Expected confidence >= 0.7, got ${rmqi.overallConfidence}`);
});

test('RMQI: all 12 categories are present', () => {
  const analysis = createAnalysis();
  const rmqi = computeRMQI(analysis);
  const expectedCategories = [
    'fidelity', 'tonalBalance', 'dynamicIntegrity', 'loudness', 'clarity',
    'stereoIntegrity', 'distortion', 'vocalQuality', 'translation',
    'musicality', 'technicalCompliance', 'releaseReadiness',
  ];
  for (const category of expectedCategories) {
    assert.ok(rmqi.categories[category], `Missing category: ${category}`);
    assert.ok(rmqi.categories[category].score >= 0 && rmqi.categories[category].score <= 100,
      `Category ${category} score out of range: ${rmqi.categories[category].score}`);
  }
});

test('RMQI: clipping detection lowers fidelity and release readiness', () => {
  const analysis = createAnalysis({
    clipping: { maxVolumeDb: 0, meanVolumeDb: -10, atFullScale: true },
  });
  const rmqi = computeRMQI(analysis);
  assert.ok(rmqi.categories.fidelity.score < 80, 'Fidelity should be reduced by clipping');
  assert.ok(rmqi.categories.releaseReadiness.score < 100, 'Release readiness should be reduced');
  assert.ok(rmqi.defects.some((d) => d.includes('Clipping') || d.includes('clipping')),
    'Should have clipping defect');
});

test('RMQI: low SNR lowers fidelity score', () => {
  const analysis = createAnalysis({ snrDb: 15 });
  const rmqi = computeRMQI(analysis);
  assert.ok(rmqi.categories.fidelity.score < 90, 'Fidelity should be reduced by low SNR');
  assert.ok(rmqi.warnings.some((w) => w.includes('SNR')), 'Should have SNR warning');
});

test('RMQI: out-of-phase stereo triggers defect', () => {
  const analysis = createAnalysis({
    correlation: { mean: -0.5, min: -0.8, samples: 100 },
    midSide: { midDb: -20, sideDb: -15, sideToMidRatioDb: 5, stereoWidth: 150, monoCompatible: false },
  });
  const rmqi = computeRMQI(analysis);
  assert.ok(rmqi.categories.stereoIntegrity.score < 70, 'Stereo integrity should be reduced');
  assert.ok(rmqi.defects.some((d) => d.includes('phase') || d.includes('cancel')),
    'Should have phase defect');
});

test('RMQI: true peak above ceiling lowers loudness score', () => {
  const analysis = createAnalysis({
    loudness: { integratedLufs: -14, truePeakDbtp: -0.5, loudnessRange: 9, thresholdLufs: -24, targetOffset: 0 },
  });
  const rmqi = computeRMQI(analysis);
  assert.ok(rmqi.categories.loudness.score < 100, 'Loudness score should be reduced by high true peak');
  assert.ok(rmqi.warnings.some((w) => w.includes('true peak') || w.includes('True peak')),
    'Should have true peak warning');
});

test('RMQI: tonal imbalance is detected', () => {
  const analysis = createAnalysis({
    bandEnergy: {
      sub: -40, bass: -15, lowMid: -20, midLow: -22, mid: -30,
      midHigh: -28, presence: -35, air: -40,
      low: -18, mid: -30, high: -40,
    },
  });
  const rmqi = computeRMQI(analysis);
  assert.ok(rmqi.categories.tonalBalance.score < 80, 'Tonal balance should be reduced');
  assert.ok(rmqi.warnings.some((w) => w.includes('Low end') || w.includes('low')),
    'Should have low-end warning');
});

test('RMQI: distortion indicators lower distortion score', () => {
  const analysis = createAnalysis({
    distortion: {
      indicators: [{ type: 'clipping', severity: 'high', detail: 'Flat factor 0.8 indicates clipping.' }],
      passed: false,
    },
    stats: { ...createAnalysis().stats, flatFactor: 0.8 },
  });
  const rmqi = computeRMQI(analysis);
  assert.ok(rmqi.categories.distortion.score < 100, 'Distortion score should be reduced');
  assert.ok(rmqi.defects.length > 0, 'Should have defects from distortion');
});

test('RMQI: QC decision is FAIL when mandatory checks fail', () => {
  const analysis = createAnalysis({
    clipping: { maxVolumeDb: 0, meanVolumeDb: -10, atFullScale: true },
    distortion: { indicators: [{ type: 'clipping', severity: 'high', detail: 'Clipping' }], passed: false },
    loudness: { integratedLufs: -14, truePeakDbtp: -0.5, loudnessRange: 9, thresholdLufs: -24, targetOffset: 0 },
    correlation: { mean: -0.3, min: -0.5, samples: 100 },
    snrDb: 10,
  });
  const rmqi = computeRMQI(analysis);
  assert.equal(rmqi.qcDecision, 'FAIL', `Expected FAIL, got ${rmqi.qcDecision}`);
});

test('RMQI: scoring model metadata is included', () => {
  const analysis = createAnalysis();
  const rmqi = computeRMQI(analysis);
  assert.ok(rmqi.scoringModel, 'Should have scoring model metadata');
  assert.equal(rmqi.scoringModel.version, '1.0');
  assert.ok(rmqi.scoringModel.categoryWeights, 'Should have category weights');
  assert.ok(rmqi.scoringModel.limitations.length > 0, 'Should document limitations');
});

test('RMQI: category weights sum to 100', () => {
  const analysis = createAnalysis();
  const rmqi = computeRMQI(analysis);
  const totalWeight = Object.values(rmqi.scoringModel.categoryWeights)
    .reduce((sum, w) => sum + w, 0);
  assert.equal(totalWeight, 100, `Category weights should sum to 100, got ${totalWeight}`);
});

test('RMQI: musicality has lower confidence (rule-based estimate)', () => {
  const analysis = createAnalysis();
  const rmqi = computeRMQI(analysis);
  assert.ok(rmqi.categories.musicality.confidence <= 0.6,
    `Musicality confidence should be low (rule-based), got ${rmqi.categories.musicality.confidence}`);
  assert.ok(rmqi.categories.musicality.note, 'Musicality should have a note about limitations');
});
