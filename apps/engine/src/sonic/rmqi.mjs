// RADAR MASTER QUALITY INDEX (RMQI) — evidence-backed audio quality assessment.
// Scores audio across 12 categories using objective measurements and
// rule-based technical assessments. Every score is traceable to measured values.
//
// Scoring model:
// - Each category is scored 0-100 based on measured values vs. expected ranges
// - Category weights determine the overall score
// - Objective measurements take precedence over rule-based assessments
// - Confidence reflects measurement quality and completeness

import { measureLoudnessReport, measureSignalStats, measureBandEnergy, measureStereoCorrelation, measureMidSideEnergy, detectClipping, detectDistortion } from './analyze.mjs';

// Category weights — sum to 100
const CATEGORY_WEIGHTS = {
  fidelity: 12,
  tonalBalance: 12,
  dynamicIntegrity: 10,
  loudness: 10,
  clarity: 10,
  stereoIntegrity: 8,
  distortion: 10,
  vocalQuality: 8,
  translation: 6,
  musicality: 5,
  technicalCompliance: 5,
  releaseReadiness: 4,
};

// Expected ranges for scoring
function scoreInRange(value, expectedMin, expectedMax, idealMin, idealMax) {
  if (value === null || value === undefined) return { score: 50, confidence: 0.3, reason: 'no measurement' };
  if (value >= idealMin && value <= idealMax) return { score: 100, confidence: 0.95, reason: 'in ideal range' };
  if (value >= expectedMin && value <= expectedMax) {
    // Linear interpolation within acceptable range
    const mid = (idealMin + idealMax) / 2;
    const dist = Math.abs(value - mid);
    const range = (idealMax - idealMin) / 2;
    const score = 100 - (dist / range) * 30;
    return { score: Math.max(70, score), confidence: 0.85, reason: 'in acceptable range' };
  }
  // Outside acceptable range — penalize based on distance
  const dist = value < expectedMin ? expectedMin - value : value - expectedMax;
  const score = Math.max(0, 70 - dist * 5);
  return { score, confidence: 0.8, reason: 'outside acceptable range' };
}

function scoreThreshold(value, threshold, direction = 'below') {
  if (value === null || value === undefined) return { score: 50, confidence: 0.3, reason: 'no measurement' };
  if (direction === 'below') {
    if (value <= threshold) return { score: 100, confidence: 0.95, reason: `below ${threshold} threshold` };
    const excess = value - threshold;
    return { score: Math.max(0, 100 - excess * 10), confidence: 0.85, reason: `${excess.toFixed(1)} dB above threshold` };
  } else {
    if (value >= threshold) return { score: 100, confidence: 0.95, reason: `above ${threshold} threshold` };
    const deficit = threshold - value;
    return { score: Math.max(0, 100 - deficit * 5), confidence: 0.85, reason: `${deficit.toFixed(1)} dB below threshold` };
  }
}

export function computeRMQI(analysis) {
  const {
    loudness, stats, bandEnergy, correlation, midSide, distortion, clipping, snrDb,
  } = analysis;

  const categories = {};
  const warnings = [];
  const defects = [];

  // 1. FIDELITY — how faithfully the source is represented
  // Based on: noise floor, SNR, distortion, clipping
  const fidelityScore = Math.min(
    scoreThreshold(snrDb, 40, 'above').score,
    scoreThreshold(stats.noiseFloorDb, -60, 'below').score,
    distortion.passed ? 100 : 40,
    clipping.atFullScale ? 20 : 100,
  );
  categories.fidelity = {
    score: fidelityScore,
    weight: CATEGORY_WEIGHTS.fidelity,
    measurements: { snrDb, noiseFloorDb: stats.noiseFloorDb, distortionPassed: distortion.passed, clipping: clipping.atFullScale },
    confidence: 0.85,
  };
  if (snrDb !== null && snrDb < 30) warnings.push(`Low SNR (${snrDb.toFixed(1)} dB) affects fidelity.`);
  if (clipping.atFullScale) defects.push('Clipping detected — fidelity compromised.');

  // 2. TONAL BALANCE — spectral distribution across frequency bands
  const low = bandEnergy.low ?? -60;
  const mid = bandEnergy.mid ?? -60;
  const high = bandEnergy.high ?? -60;
  const presence = bandEnergy.presence ?? -60;
  const tonalScore = Math.min(
    scoreInRange(low - mid, -6, 6, -3, 3).score,      // low vs mid balance
    scoreInRange(high - mid, -18, 0, -12, -6).score,   // high vs mid balance
    scoreInRange(presence - mid, -12, 0, -6, -3).score, // presence vs mid
  );
  categories.tonalBalance = {
    score: tonalScore,
    weight: CATEGORY_WEIGHTS.tonalBalance,
    measurements: { low, mid, high, presence, lowVsMid: low - mid, highVsMid: high - mid },
    confidence: 0.9,
  };
  if (low > mid + 6) warnings.push('Low end dominant — mix may be muddy.');
  if (high < mid - 18) warnings.push('High-frequency energy low — recording may sound dull.');

  // 3. DYNAMIC INTEGRITY — preservation of dynamic range
  const lra = loudness.loudnessRange;
  const crest = stats.crestFactor;
  const dynamicScore = Math.min(
    scoreInRange(lra, 5, 20, 8, 14).score,
    scoreInRange(crest, 6, 20, 8, 14).score,
  );
  categories.dynamicIntegrity = {
    score: dynamicScore,
    weight: CATEGORY_WEIGHTS.dynamicIntegrity,
    measurements: { loudnessRange: lra, crestFactor: crest },
    confidence: 0.9,
  };
  if (lra > 15) warnings.push(`Wide loudness range (${lra.toFixed(1)} LU) may cause inconsistent playback.`);
  if (lra < 5) warnings.push(`Narrow loudness range (${lra.toFixed(1)} LU) — over-compressed.`);

  // 4. LOUDNESS — loudness accuracy and headroom
  const integratedLufs = loudness.integratedLufs;
  const truePeak = loudness.truePeakDbtp;
  const loudnessScore = Math.min(
    scoreInRange(integratedLufs, -20, -8, -16, -12).score,
    scoreThreshold(truePeak, -1.0, 'below').score,
  );
  categories.loudness = {
    score: loudnessScore,
    weight: CATEGORY_WEIGHTS.loudness,
    measurements: { integratedLufs, truePeakDbtp: truePeak, loudnessRange: lra },
    confidence: 0.95,
  };
  if (truePeak > -1.0) warnings.push(`True peak ${truePeak.toFixed(1)} dBTP exceeds -1 dBTP ceiling.`);

  // 5. CLARITY — midrange and presence definition
  const midEnergy = bandEnergy.mid ?? -60;
  const presenceEnergy = bandEnergy.presence ?? -60;
  const lowMidEnergy = bandEnergy.lowMid ?? -60;
  const clarityScore = Math.min(
    scoreInRange(presenceEnergy - midEnergy, -6, 6, -3, 3).score,
    scoreThreshold(lowMidEnergy - midEnergy, 4, 'below').score, // low-mid shouldn't mask mid
  );
  categories.clarity = {
    score: clarityScore,
    weight: CATEGORY_WEIGHTS.clarity,
    measurements: { midEnergy, presenceEnergy, lowMidEnergy, presenceVsMid: presenceEnergy - midEnergy },
    confidence: 0.85,
  };
  if (lowMidEnergy > midEnergy + 4) warnings.push('Low-mid congestion may mask midrange clarity.');

  // 6. STEREO INTEGRITY — phase, width, mono compatibility
  let stereoScore = 100;
  const stereoMeasurements = {};
  if (correlation) {
    stereoMeasurements.correlation = correlation.mean;
    stereoScore = Math.min(stereoScore, scoreInRange(correlation.mean, -0.5, 1.0, 0.3, 0.9).score);
    if (correlation.mean < 0.2) warnings.push(`Low stereo correlation (${correlation.mean.toFixed(2)}) — mono compatibility at risk.`);
    if (correlation.mean < 0) defects.push('Out-of-phase stereo — mono fold-down will cancel.');
  }
  if (midSide) {
    stereoMeasurements.sideToMidRatioDb = midSide.sideToMidRatioDb;
    stereoMeasurements.stereoWidth = midSide.stereoWidth;
    stereoScore = Math.min(stereoScore, midSide.monoCompatible ? 100 : 60);
    if (!midSide.monoCompatible) warnings.push('Side channel too loud relative to mid — mono compatibility may suffer.');
  }
  categories.stereoIntegrity = {
    score: stereoScore,
    weight: CATEGORY_WEIGHTS.stereoIntegrity,
    measurements: stereoMeasurements,
    confidence: correlation ? 0.9 : 0.5,
  };

  // 7. DISTORTION — absence of unwanted artifacts
  const distortionScore = distortion.passed ? 100 : Math.max(0, 100 - distortion.indicators.length * 25);
  categories.distortion = {
    score: distortionScore,
    weight: CATEGORY_WEIGHTS.distortion,
    measurements: { indicators: distortion.indicators, flatFactor: stats.flatFactor, zeroCrossingsRate: stats.zeroCrossingsRate },
    confidence: 0.85,
  };
  defects.push(...distortion.indicators.map((i) => i.detail));

  // 8. VOCAL QUALITY — presence and intelligibility (relevant for music with vocals and spoken word)
  const vocalScore = Math.min(
    scoreInRange(presence - mid, -6, 6, -3, 3).score,
    scoreThreshold(lowMidEnergy - mid, 4, 'below').score,
  );
  categories.vocalQuality = {
    score: vocalScore,
    weight: CATEGORY_WEIGHTS.vocalQuality,
    measurements: { presenceVsMid: presence - mid, lowMidVsMid: lowMidEnergy - mid },
    confidence: 0.75,
  };

  // 9. TRANSLATION — how well the mix translates across playback systems
  // Based on: sub-bass control, mono compatibility, spectral balance
  const sub = bandEnergy.sub ?? -60;
  const bass = bandEnergy.bass ?? -60;
  const translationScore = Math.min(
    scoreThreshold(sub - bass, 6, 'below').score, // sub shouldn't dominate bass
    midSide?.monoCompatible ? 100 : 50,
    scoreInRange(low - mid, -6, 6, -3, 3).score,
  );
  categories.translation = {
    score: translationScore,
    weight: CATEGORY_WEIGHTS.translation,
    measurements: { subVsBass: sub - bass, monoCompatible: midSide?.monoCompatible },
    confidence: 0.8,
  };
  if (sub > bass + 6) warnings.push('Excessive sub-bass may not translate to small speakers.');

  // 10. MUSICALITY — subjective quality proxy based on dynamic and tonal characteristics
  // This is a rule-based estimate, not a listening evaluation
  const musicalityScore = (categories.dynamicIntegrity.score + categories.tonalBalance.score + categories.clarity.score) / 3;
  categories.musicality = {
    score: musicalityScore,
    weight: CATEGORY_WEIGHTS.musicality,
    measurements: { dynamicScore: categories.dynamicIntegrity.score, tonalScore: categories.tonalBalance.score, clarityScore: categories.clarity.score },
    confidence: 0.5, // Lower confidence — this is an estimate
    note: 'Rule-based estimate. Subjective listening evaluation required for definitive assessment.',
  };

  // 11. TECHNICAL COMPLIANCE — adherence to delivery specifications
  const complianceChecks = [];
  if (loudness.truePeakDbtp <= -1.0) complianceChecks.push(true); else complianceChecks.push(false);
  if (stats.dcOffset === null || Math.abs(stats.dcOffset) < 0.001) complianceChecks.push(true); else complianceChecks.push(false);
  if (correlation === null || correlation.mean > -0.5) complianceChecks.push(true); else complianceChecks.push(false);
  const complianceScore = (complianceChecks.filter(Boolean).length / complianceChecks.length) * 100;
  categories.technicalCompliance = {
    score: complianceScore,
    weight: CATEGORY_WEIGHTS.technicalCompliance,
    measurements: { truePeakOk: loudness.truePeakDbtp <= -1.0, dcOffsetOk: Math.abs(stats.dcOffset ?? 0) < 0.001, phaseOk: correlation === null || correlation.mean > -0.5 },
    confidence: 0.95,
  };

  // 12. RELEASE READINESS — overall readiness for distribution
  const mandatoryChecks = [
    !clipping.atFullScale,
    distortion.passed,
    loudness.truePeakDbtp <= -1.0,
    snrDb === null || snrDb >= 20,
    correlation === null || correlation.mean >= 0,
  ];
  const releaseScore = (mandatoryChecks.filter(Boolean).length / mandatoryChecks.length) * 100;
  categories.releaseReadiness = {
    score: releaseScore,
    weight: CATEGORY_WEIGHTS.releaseReadiness,
    measurements: { mandatoryChecksPassed: mandatoryChecks.filter(Boolean).length, mandatoryChecksTotal: mandatoryChecks.length },
    confidence: 0.9,
  };
  if (!mandatoryChecks.every(Boolean)) {
    defects.push('Mandatory QC checks failed — not release-ready.');
  }

  // Compute overall score (weighted average)
  let totalWeightedScore = 0;
  let totalWeight = 0;
  for (const [name, cat] of Object.entries(categories)) {
    totalWeightedScore += cat.score * cat.weight;
    totalWeight += cat.weight;
  }
  const overallScore = totalWeight > 0 ? totalWeightedScore / totalWeight : 0;

  // Compute overall confidence (weighted average of category confidences)
  let totalWeightedConfidence = 0;
  for (const [name, cat] of Object.entries(categories)) {
    totalWeightedConfidence += cat.confidence * cat.weight;
  }
  const overallConfidence = totalWeight > 0 ? totalWeightedConfidence / totalWeight : 0.5;

  // QC decision
  const qcDecision = overallScore >= 80 && defects.length === 0
    ? 'PASS'
    : overallScore >= 60 && defects.length <= 2
      ? 'CONDITIONAL_PASS'
      : 'FAIL';

  return {
    overallScore: Math.round(overallScore * 10) / 10,
    overallConfidence: Math.round(overallConfidence * 100) / 100,
    categories,
    warnings,
    defects,
    qcDecision,
    scoringModel: {
      version: '1.0',
      description: 'RMQI v1.0 — evidence-backed quality assessment using objective measurements and rule-based technical assessments.',
      categoryWeights: CATEGORY_WEIGHTS,
      limitations: [
        'Musicality score is a rule-based estimate, not a listening evaluation.',
        'Vocal quality assumes mid/presence band analysis is representative of vocal content.',
        'Translation score is based on technical proxies, not listening tests on multiple systems.',
      ],
    },
    assessedAt: new Date().toISOString(),
  };
}

// Convenience: run full analysis and compute RMQI in one call
export async function analyzeAndScoreRMQI(filePath, { signal, onProgress = () => {} } = {}) {
  const { diagnoseAudio } = await import('./analyze.mjs');
  onProgress({ stage: 'ANALYZING', progress: 10, message: 'Running comprehensive audio analysis.' });
  const analysis = await diagnoseAudio(filePath, { signal, onProgress });
  onProgress({ stage: 'SCORING', progress: 90, message: 'Computing RMQI quality scores.' });
  const rmqi = computeRMQI(analysis);
  return { analysis, rmqi };
}
