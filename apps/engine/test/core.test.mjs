import test from 'node:test';
import assert from 'node:assert/strict';
import { PROFILES, canTransition, generateCandidates, generateCropPlan, matchTemplate, normalizeAspect, validateMetadata } from '../src/core.mjs';

test('the ten content profiles are configurable and carry normalized score weights', () => {
  assert.equal(Object.keys(PROFILES).length, 10);
  for (const profile of Object.values(PROFILES)) {
    const total = Object.values(profile.weights).reduce((sum, weight) => sum + weight, 0);
    assert.ok(Math.abs(total - 1) < 1e-8);
  }
  assert.notDeepEqual(PROFILES.wildlife.weights, PROFILES.comedy.weights);
  assert.notDeepEqual(PROFILES.boxing.weights, PROFILES.biography.weights);
});

test('metadata validation rejects missing or unusable video streams', () => {
  assert.throws(() => validateMetadata(undefined), /missing/);
  assert.throws(() => validateMetadata({ duration: 0, width: 1280, height: 720, videoCodec: 'h264' }), /duration/);
  assert.throws(() => validateMetadata({ duration: 1, width: 0, height: 720, videoCodec: 'h264' }), /width and height/);
  assert.throws(() => validateMetadata({ duration: 1, width: 1280, height: 720 }), /codec/);
  assert.equal(validateMetadata({ duration: 1, width: 1280, height: 720, videoCodec: 'h264' }).duration, 1);
});

test('candidate discovery emits actual explainable signal contributions and bounded windows', () => {
  const signals = Array.from({ length: 50 }, (_, time) => ({
    time, motion: time >= 20 && time <= 28 ? 0.85 : 0.1,
    audio: time >= 20 && time <= 28 ? 0.9 : 0.15, sceneChange: time === 20 || time === 35,
  }));
  const candidates = generateCandidates({ sourceId: 'source-1', duration: 50, profile: 'boxing', signals, minSeconds: 6, preferredSeconds: 10, maxSeconds: 16, limit: 4 });
  assert.ok(candidates.length >= 2);
  assert.ok(candidates.every((candidate) => candidate.start >= 0 && candidate.end <= 50 && candidate.duration > 0));
  assert.ok(candidates.every((candidate) => candidate.score >= 0 && candidate.score <= 1));
  assert.ok(candidates.every((candidate) => Object.keys(candidate.scoreBreakdown).length === 5));
  assert.ok(candidates.some((candidate) => candidate.signals.includes('elevated visual motion in sampled frames')));
  assert.ok(candidates.every((candidate) => candidate.reviewStatus === 'PENDING'));
});

test('short media produces a single in-bounds candidate instead of fabricated padding', () => {
  const candidates = generateCandidates({ sourceId: 's', duration: 3, profile: 'wildlife', signals: [{ time: 0, motion: 0.1, audio: 0.1, sceneChange: false }, { time: 2, motion: 0.2, audio: 0.3, sceneChange: false }] });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].start, 0);
  assert.equal(candidates[0].end, 3);
});

test('supported output aspect ratios are explicit', () => {
  assert.equal(normalizeAspect('9:16').ratio, 9 / 16);
  assert.equal(normalizeAspect('1:1').ratio, 1);
  assert.equal(normalizeAspect('16:9').ratio, 16 / 9);
  assert.throws(() => normalizeAspect('4:3'), /Unsupported/);
});

test('crop planning clamps and smooths subject framing and reports confidence warnings', () => {
  const plan = generateCropPlan([
    { time: 0, x: 10, y: 40, width: 30, height: 90, confidence: 0.9 },
    { time: 1, x: 190, y: 45, width: 30, height: 90, confidence: 0.2 },
    { time: 2, x: 280, y: 40, width: 30, height: 90, confidence: 0.9 },
  ], { sourceWidth: 320, sourceHeight: 180, aspect: '9:16' });
  assert.equal(plan.aspect, '9:16');
  assert.ok(plan.keyframes.every((point) => point.x >= 0 && point.x + point.width <= 320));
  assert.ok(plan.keyframes.every((point) => point.y >= 0 && point.y + point.height <= 180));
  assert.ok(plan.warnings.some((warning) => warning.includes('confidence')));
  assert.equal(plan.keyframes[0].width / plan.keyframes[0].height, 9 / 16);
});

test('template matching follows a visible object and calculates confidence', () => {
  const width = 32;
  const height = 24;
  const templateWidth = 6;
  const templateHeight = 5;
  const frame = new Uint8Array(width * height);
  for (let y = 0; y < templateHeight; y++) for (let x = 0; x < templateWidth; x++) frame[(8 + y) * width + (18 + x)] = 255;
  const template = new Uint8Array(templateWidth * templateHeight).fill(255);
  const result = matchTemplate(frame, width, height, template, templateWidth, templateHeight, { x: 10, y: 7 }, 12);
  assert.equal(result.x, 18);
  assert.equal(result.y, 8);
  assert.ok(result.confidence > 0.99);
});

test('the processing state machine rejects skipped or invalid transitions', () => {
  assert.equal(canTransition('INGESTED', 'PROBING'), true);
  assert.equal(canTransition('ANALYSING', 'GENERATING_CANDIDATES'), true);
  assert.equal(canTransition('DETECTING_SUBJECTS', 'READY_FOR_REVIEW'), true);
  assert.equal(canTransition('RENDERING', 'VALIDATING'), true);
  assert.equal(canTransition('VALIDATING', 'EXPORTED'), true);
  assert.equal(canTransition('INGESTED', 'EXPORTED'), false);
  assert.equal(canTransition('EXPORTED', 'CANCELLED'), false);
});
