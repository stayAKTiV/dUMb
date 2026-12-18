// SONiC Director (Phase 5).
// The director owns the processing decision and the quality approval. It does
// not process audio itself: it classifies the job, assigns specialist roles,
// produces a structured processing contract, and approves or rejects the QC
// result. Every decision is recorded so the engineering report can explain it.

import { SONIC_PROFILES, validateSonicConfig } from './profiles.mjs';

export const SONIC_SPECIALISTS = Object.freeze({
  restoration: {
    id: 'restoration',
    title: 'Restoration Specialist',
    owns: ['declip', 'declick', 'denoise', 'hum-notch', 'rumble-filter'],
    contract: 'Return a restored file plus before/after measurements; never overwrite the source; fail QC if the noise floor rises or the speech band collapses.',
  },
  mixing: {
    id: 'mixing',
    title: 'Mixing Specialist',
    owns: ['track-gain', 'track-pan', 'mix-bus', 'summing'],
    contract: 'Mix supplied tracks only; never present source separation as original stem recovery; preserve every source file.',
  },
  mastering: {
    id: 'mastering',
    title: 'Mastering Specialist',
    owns: ['eq', 'dynamics', 'de-esser', 'stereo', 'loudness', 'limiter'],
    contract: 'Apply the adaptive chain, two-pass loudness normalization and true-peak limiting; re-measure the rendered output.',
  },
  qc: {
    id: 'qc',
    title: 'Quality Control Engineer',
    owns: ['loudness-verification', 'true-peak-verification', 'duration-check', 'decode-check', 'source-integrity'],
    contract: 'Approve only when every measured check passes; reject with the failing measurement named.',
  },
});

// Classify the job and pick the specialists that must be involved.
export function classifySonicJob({ kind, config, diagnosis }) {
  const settings = validateSonicConfig(config);
  const domain = diagnosis?.classification?.domain ?? settings.domain;
  const specialists = [];
  if (kind === 'restore') specialists.push('restoration');
  if (kind === 'mix') specialists.push('mixing');
  specialists.push('mastering', 'qc');
  return { kind, domain, profile: settings.profile, specialists };
}

// Build the structured processing contract the director hands to the
// specialists. This is the single source of truth for what will run.
export function buildProcessingContract({ kind, config, diagnosis }) {
  const settings = validateSonicConfig(config);
  const classification = classifySonicJob({ kind, config: settings, diagnosis });
  const defects = diagnosis?.defects ?? [];
  const risks = diagnosis?.risks ?? [];
  return {
    contractVersion: 1,
    kind,
    profile: settings.profile,
    domain: classification.domain,
    targetLufs: settings.targetLufs,
    truePeakCeiling: settings.truePeakCeiling,
    loudnessRange: settings.loudnessRange,
    tone: settings.tone,
    dynamics: settings.dynamics,
    noiseReduction: settings.noiseReduction,
    specialists: classification.specialists,
    diagnosisSummary: {
      defects, risks,
      snrDb: diagnosis?.snrDb ?? null,
      correlation: diagnosis?.correlation?.mean ?? null,
      integratedLufs: diagnosis?.loudness?.integratedLufs ?? null,
      truePeakDbtp: diagnosis?.loudness?.truePeakDbtp ?? null,
    },
    approvalRequired: true,
  };
}

// The director's quality gate. Approves only when the measured output meets
// the contract; otherwise rejects and names the failing check.
export function approveSonicResult({ contract, report }) {
  const checks = [];
  const master = report?.master ?? report;
  const verification = master?.verification ?? master?.master?.verification;
  const metadata = master?.metadata ?? master?.master?.metadata;
  if (!verification) {
    return { approved: false, checks: [{ name: 'measurement', passed: false, detail: 'No verification measurement was produced.' }] };
  }
  const loudnessDelta = Math.abs(verification.integratedLufs - contract.targetLufs);
  checks.push({
    name: 'loudnessTarget',
    passed: loudnessDelta <= 1,
    detail: `measured ${verification.integratedLufs.toFixed(1)} LUFS vs target ${contract.targetLufs} LUFS (Δ ${loudnessDelta.toFixed(1)} LU)`,
  });
  checks.push({
    name: 'truePeakCeiling',
    passed: verification.truePeakDbtp <= contract.truePeakCeiling + 0.5,
    detail: `measured ${verification.truePeakDbtp.toFixed(1)} dBTP vs ceiling ${contract.truePeakCeiling} dBTP`,
  });
  if (metadata) {
    checks.push({
      name: 'sampleRate',
      passed: metadata.sampleRate === 48000,
      detail: `sample rate ${metadata.sampleRate} Hz`,
    });
  }
  return { approved: checks.every((check) => check.passed), checks };
}

// Convenience: the director's full decision record for a completed job.
export function directSonicJob({ kind, config, diagnosis, report }) {
  const contract = buildProcessingContract({ kind, config, diagnosis });
  const approval = approveSonicResult({ contract, report });
  return {
    director: 'RADAR SONiC ENGINE',
    contract,
    approval,
    decidedAt: new Date().toISOString(),
  };
}

export { SONIC_PROFILES };
