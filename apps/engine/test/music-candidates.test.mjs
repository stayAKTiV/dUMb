import test from 'node:test';
import assert from 'node:assert/strict';
import { generateMusicVideoCandidates, buildMusicVideoFeatures, resolvePrimarySubjectId, MUSIC_VIDEO_DURATIONS, MUSIC_VIDEO_WEIGHTS } from '../src/music.mjs';

function makeSignals(seconds, pattern) {
  const rows = [];
  for (let time = 0; time < seconds; time += 1) {
    rows.push({ time, motion: pattern.motion(time), sceneChange: pattern.sceneChange(time), audio: pattern.audio(time) });
  }
  return rows;
}

const flatPattern = { motion: () => 0.02, sceneChange: () => false, audio: () => 0.3 };

function makeVision({ primaryId = 'P1', secondaryId = 'P2', frames = 30, primaryUntil = Infinity, primaryFrom = 0 } = {}) {
  const visionFrames = [];
  for (let index = 0; index < frames; index += 1) {
    const time = index;
    const people = [];
    if (time >= primaryFrom && time <= primaryUntil) {
      people.push({ subjectId: primaryId, box: { x: 0.4, y: 0.2, width: 0.3, height: 0.6 }, confidence: 0.9, state: 'TRACKED' });
    } else {
      people.push({ subjectId: secondaryId, box: { x: 0.1, y: 0.25, width: 0.35, height: 0.55 }, confidence: 0.85, state: 'TRACKED' });
    }
    visionFrames.push({ time, people });
  }
  return {
    frames: visionFrames,
    subjects: [
      { id: primaryId, label: 'Person 1', frames, meanConfidence: 0.9, firstSeen: 0, lastSeen: frames - 1, meanBox: { x: 0.4, y: 0.2, width: 0.3, height: 0.6 } },
      { id: secondaryId, label: 'Person 2', frames, meanConfidence: 0.85, firstSeen: 0, lastSeen: frames - 1, meanBox: { x: 0.1, y: 0.25, width: 0.35, height: 0.55 } },
    ],
    sourceWidth: 1920, sourceHeight: 1080,
  };
}

test('music-video durations and weights are the documented configuration', () => {
  assert.deepEqual([...MUSIC_VIDEO_DURATIONS], [15, 30, 45, 60]);
  const total = Object.values(MUSIC_VIDEO_WEIGHTS).reduce((sum, weight) => sum + weight, 0);
  assert.ok(Math.abs(total - 1) < 1e-8);
});

test('unsupported clip durations are rejected with the supported list', () => {
  assert.throws(() => generateMusicVideoCandidates({ sourceId: 's', duration: 120, signals: makeSignals(120, flatPattern), targetSeconds: 20 }), /15, 30, 45, 60/);
  assert.throws(() => generateMusicVideoCandidates({ sourceId: 's', duration: 0, signals: [] }), /Duration must be positive/);
  assert.deepEqual(generateMusicVideoCandidates({ sourceId: 's', duration: 120, signals: [] }), []);
});

test('candidates carry the complete Build 04 candidate shape', () => {
  const signals = makeSignals(90, { motion: (time) => (time % 30 < 15 ? 0.09 : 0.03), sceneChange: (time) => time % 30 === 0, audio: () => 0.7 });
  const candidates = generateMusicVideoCandidates({ sourceId: 'src', duration: 90, signals, vision: makeVision(), primarySubjectId: 'P1', targetSeconds: 30 });
  assert.ok(candidates.length >= 2);
  for (const candidate of candidates) {
    for (const field of ['start', 'end', 'duration', 'primaryCharacterIdentity', 'characterTrackingConfidence', 'clipQualityScore', 'sceneDescription', 'reasonForSelection', 'suggestedAspectRatios', 'cropConfidence', 'warnings']) {
      assert.ok(field in candidate, `candidate is missing ${field}`);
    }
    assert.equal(candidate.primaryCharacterIdentity, 'P1');
    assert.equal(candidate.duration, 30);
    assert.ok(candidate.clipQualityScore > 0 && candidate.clipQualityScore <= 1);
    assert.ok(Array.isArray(candidate.suggestedAspectRatios) && candidate.suggestedAspectRatios.length);
    assert.ok(candidate.sceneDescription.length > 10);
  }
});

test('clips honour the configured duration: 15s windows differ from 30s windows', () => {
  const signals = makeSignals(120, flatPattern);
  const short = generateMusicVideoCandidates({ sourceId: 's', duration: 120, signals, targetSeconds: 15, limit: 12 });
  const long = generateMusicVideoCandidates({ sourceId: 's', duration: 120, signals, targetSeconds: 60, limit: 12 });
  for (const candidate of short) assert.equal(candidate.duration, 15);
  for (const candidate of long) assert.equal(candidate.duration, 60);
});

test('high-energy artist windows outrank empty windows with identical coverage', () => {
  const seconds = 120;
  const signals = makeSignals(seconds, {
    motion: (time) => (time < 60 ? 0.12 : 0.01),
    sceneChange: () => false,
    audio: (time) => (time < 60 ? 0.85 : 0.1),
  });
  const candidates = generateMusicVideoCandidates({ sourceId: 's', duration: seconds, signals, vision: makeVision({ primaryUntil: 59 }), primarySubjectId: 'P1', targetSeconds: 30, limit: 4 });
  const best = candidates[0];
  assert.ok(best.start < 60, `expected the energetic artist half to rank first, got start ${best.start}`);
});

test('overlapping duplicate windows are suppressed so clips do not repeat the same moment', () => {
  const signals = makeSignals(120, { motion: () => 0.1, sceneChange: () => false, audio: () => 0.8 });
  const candidates = generateMusicVideoCandidates({ sourceId: 's', duration: 120, signals, targetSeconds: 30, limit: 8 });
  for (let a = 0; a < candidates.length; a++) {
    for (let b = a + 1; b < candidates.length; b++) {
      const overlap = Math.min(candidates[a].end, candidates[b].end) - Math.max(candidates[a].start, candidates[b].start);
      assert.ok(overlap <= Math.min(candidates[a].duration, candidates[b].duration) * 0.35, `candidates ${a} and ${b} overlap by ${overlap.toFixed(2)}s`);
    }
  }
});

test('window starts snap to measured scene changes', () => {
  const signals = makeSignals(90, { motion: () => 0.05, sceneChange: (time) => time === 30 || time === 60, audio: () => 0.5 });
  const candidates = generateMusicVideoCandidates({ sourceId: 's', duration: 90, signals, targetSeconds: 30, limit: 3 });
  const starts = candidates.map((candidate) => candidate.start);
  assert.ok(starts.some((start) => Math.abs(start - 30) < 0.01 || Math.abs(start - 60) < 0.01 || Math.abs(start) < 0.01), `no candidate starts on a scene boundary: ${starts}`);
});

test('windows without the primary artist are penalized and warned, not silently promoted', () => {
  const signals = makeSignals(120, flatPattern);
  const candidates = generateMusicVideoCandidates({ sourceId: 's', duration: 120, signals, vision: makeVision({ primaryUntil: -1 }), primarySubjectId: 'P1', targetSeconds: 30, limit: 4 });
  assert.ok(candidates.length > 0);
  for (const candidate of candidates) {
    assert.ok(candidate.warnings.some((warning) => /primary artist was not detected|No tracked people/i.test(warning)), 'a warning must explain the missing primary artist');
  }
});

test('ambiguous identity defaults to the dominant detected subject and can be overridden', () => {
  const vision = makeVision();
  assert.equal(resolvePrimarySubjectId({ vision }), 'P1');
  assert.equal(resolvePrimarySubjectId({ vision, primarySubjectId: 'P2' }), 'P2');
  assert.equal(resolvePrimarySubjectId({ vision: { subjects: [] } }), null);
});

test('feature rows separate close-ups, ensembles and artist visibility', () => {
  const signals = makeSignals(4, flatPattern);
  const vision = makeVision({ frames: 4 });
  const features = buildMusicVideoFeatures({ signals, vision, primarySubjectId: 'P1', sourceWidth: 1920, sourceHeight: 1080 });
  assert.equal(features.length, 4);
  for (const row of features) {
    assert.equal(row.artistVisible, true);
    assert.ok(row.artistConfidence > 0.8);
    assert.ok(row.closeUp >= 0 && row.closeUp <= 1);
    assert.ok(row.artistCenterOffset < 0.15);
  }
  const ensembleVision = makeVision({ primaryUntil: -1 });
  const ensemble = buildMusicVideoFeatures({ signals, vision: ensembleVision, primarySubjectId: 'P1' });
  for (const row of ensemble) {
    assert.equal(row.artistVisible, false);
    assert.equal(row.ensemble, true);
  }
});
