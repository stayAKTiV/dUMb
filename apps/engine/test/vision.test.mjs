import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createVisionDetection, bodyEnvelopeFromPose, validateVisionTrack, POSE_KEYPOINTS,
} from '../src/vision/contract.mjs';
import { MultiPersonTracker } from '../src/vision/tracker.mjs';
import { visionOptions, detectPeopleInSource, trackPerformerInWindow } from '../src/vision/pipeline.mjs';
import { generateCropPlan } from '../src/core.mjs';

const SOURCE_WIDTH = 1920;
const SOURCE_HEIGHT = 1080;
const INPUT_WIDTH = 224;
const INPUT_HEIGHT = 126;

function detection(x, y, width, height, confidence = 0.9) {
  return { box: { x, y, width, height }, confidence };
}

function poseFor(box, score = 0.9) {
  const px = box.x * INPUT_WIDTH;
  const py = box.y * INPUT_HEIGHT;
  const pw = box.width * INPUT_WIDTH;
  const ph = box.height * INPUT_HEIGHT;
  const cx = px + pw / 2;
  const at = (dx, dy) => ({ x: cx + dx * pw, y: py + dy * ph, score });
  const parts = {
    nose: at(0, 0.04),
    left_eye: at(-0.05, 0.02), right_eye: at(0.05, 0.02),
    left_ear: at(-0.11, 0.04), right_ear: at(0.11, 0.04),
    left_shoulder: at(-0.15, 0.18), right_shoulder: at(0.15, 0.18),
    left_elbow: at(-0.27, 0.12), right_elbow: at(0.27, 0.12),
    left_wrist: at(-0.32, -0.02), right_wrist: at(0.32, -0.02),
    left_hip: at(-0.12, 0.55), right_hip: at(0.12, 0.55),
    left_knee: at(-0.13, 0.78), right_knee: at(0.13, 0.78),
    left_ankle: at(-0.14, 0.97), right_ankle: at(0.14, 0.97),
  };
  return {
    keypoints: POSE_KEYPOINTS.map((name) => ({ part: name, x: parts[name].x, y: parts[name].y, score: parts[name].score })),
  };
}

function mockRuntime() {
  return { info: { library: 'mock', backend: 'mock' } };
}

function rgbBuffer() {
  return Buffer.alloc(INPUT_WIDTH * INPUT_HEIGHT * 3, 128);
}

function pipelineOptions() {
  return {
    ...visionOptions(),
    sampleFps: 2,
    trackFps: 2,
    inputWidth: INPUT_WIDTH,
    maxFrames: 200,
    runtime: mockRuntime(),
  };
}

async function* frameSourceOf(layout, count) {
  for (let i = 0; i < count; i++) yield rgbBuffer();
}

test('tracker keeps one stable id for a walking person', () => {
  const tracker = new MultiPersonTracker();
  let snapshot = [];
  for (let i = 0; i < 20; i++) {
    snapshot = tracker.step(i / 5, [detection(0.1 + i * 0.025, 0.4, 0.18, 0.5)]);
  }
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].id, 1);
  assert.equal(snapshot[0].state, 'ACTIVE');
  assert.ok(snapshot[0].box.x > 0.5 && snapshot[0].box.x < 0.65, 'track followed the walk');
});

test('tracker maintains two distinct ids for two people', () => {
  const tracker = new MultiPersonTracker();
  let snapshot = [];
  for (let i = 0; i < 10; i++) {
    snapshot = tracker.step(i / 2, [detection(0.15, 0.3, 0.2, 0.5), detection(0.65, 0.3, 0.2, 0.5)]);
  }
  assert.equal(snapshot.length, 2);
  assert.equal(new Set(snapshot.map((track) => track.id)).size, 2);
  for (const track of snapshot) assert.equal(track.state, 'ACTIVE');
});

test('tracker coasts through a short occlusion with the same id', () => {
  const tracker = new MultiPersonTracker();
  let snapshot = [];
  const statesDuringGap = [];
  for (let i = 0; i < 20; i++) {
    const detections = (i >= 8 && i <= 10) ? [] : [detection(0.3 + i * 0.004, 0.35, 0.2, 0.5)];
    snapshot = tracker.step(i / 2, detections);
    if (i >= 8 && i <= 10) statesDuringGap.push(snapshot[0]?.state);
  }
  assert.equal(snapshot[0].id, 1, 'identity survives a short occlusion');
  assert.deepEqual(statesDuringGap, ['OCCLUDED', 'OCCLUDED', 'OCCLUDED']);
});

test('a person who leaves for longer than the hold window returns as a new id', () => {
  const tracker = new MultiPersonTracker();
  let snapshot = [];
  for (let i = 0; i < 10; i++) snapshot = tracker.step(i / 2, [detection(0.3, 0.35, 0.2, 0.5)]);
  for (let i = 10; i < 20; i++) snapshot = tracker.step(i / 2, []);
  assert.equal(snapshot.length, 0, 'the lost track is dropped');
  snapshot = tracker.step(10, [detection(0.3, 0.35, 0.2, 0.5)]);
  assert.equal(snapshot[0].id, 2, 're-entry must not silently resume the old identity');
});

test('crossing people expose identity ambiguity instead of hiding it', () => {
  const tracker = new MultiPersonTracker({ minHitsToConfirm: 1 });
  let sawAmbiguity = false;
  for (let i = 0; i < 26; i++) {
    const t = i / 4;
    const snapshot = tracker.step(t, [detection(0.2 + t * 0.06, 0.4, 0.18, 0.5), detection(0.8 - t * 0.06, 0.4, 0.18, 0.5)]);
    if (snapshot.some((track) => track.ambiguous)) sawAmbiguity = true;
  }
  assert.ok(sawAmbiguity, 'the crossing window must flag ambiguity on at least one frame');
});

test('low-confidence detections never start a track', () => {
  const tracker = new MultiPersonTracker();
  let snapshot = [];
  for (let i = 0; i < 6; i++) snapshot = tracker.step(i / 2, [detection(0.3, 0.35, 0.2, 0.5, 0.1)]);
  assert.equal(snapshot.length, 0);
});

test('detection records validate inputs and classify visibility from pose coverage', () => {
  assert.throws(() => createVisionDetection({ time: 0, box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, confidence: 1.5 }), /confidence/);
  assert.throws(() => createVisionDetection({ time: 0, box: { x: 0.1, y: 0.1, width: 0, height: 0.2 }, confidence: 0.5 }), /positive/);
  assert.throws(() => createVisionDetection({ time: -1, box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, confidence: 0.5 }), /time/);
  const box = { x: 0.1, y: 0.1, width: 0.2, height: 0.6 };
  const full = createVisionDetection({ time: 1, box, confidence: 0.9, pose: { landmarks: poseFor(box).keypoints.map((point) => ({ name: point.part, x: point.x / INPUT_WIDTH, y: point.y / INPUT_HEIGHT, score: point.score })) } });
  assert.equal(full.visibility, 'FULL_BODY');
  assert.equal(full.poseLandmarks.length, 17);
  assert.equal(full.trackingSource, 'automatic_vision');
  const few = poseFor(box).keypoints.slice(0, 6).map((point) => ({ name: point.part, x: point.x / INPUT_WIDTH, y: point.y / INPUT_HEIGHT, score: point.score }));
  const partial = createVisionDetection({ time: 1, box, confidence: 0.9, pose: { landmarks: few } });
  assert.equal(partial.visibility, 'PARTIAL');
  const none = createVisionDetection({ time: 1, box, confidence: 0.9 });
  assert.equal(none.visibility, 'BOX_ONLY');
});

test('the body envelope extends to visible limbs and falls back to the detector box', () => {
  const box = { x: 0.3, y: 0.3, width: 0.2, height: 0.5 };
  const pose = { landmarks: poseFor(box).keypoints.map((point) => ({ name: point.part, x: point.x / INPUT_WIDTH, y: point.y / INPUT_HEIGHT, score: point.score })) };
  const envelope = bodyEnvelopeFromPose(pose, box);
  assert.equal(envelope.quality, 'FULL_BODY');
  assert.ok(envelope.box.y < box.y, 'raised wrists must raise the envelope top');
  assert.ok(envelope.box.width >= box.width);
  const sparse = { landmarks: pose.landmarks.slice(0, 4) };
  const fallback = bodyEnvelopeFromPose(sparse, box);
  assert.equal(fallback.quality, 'BOX_ONLY');
  assert.deepEqual(fallback.box, box);
});

test('vision track validation enforces sorted times, bounds and pixel units', () => {
  assert.throws(() => validateVisionTrack([{ time: 1, x: 0, y: 0, width: 10, height: 10, confidence: 0.5 }, { time: 0.5, x: 0, y: 0, width: 10, height: 10, confidence: 0.5 }], { sourceWidth: 1000, sourceHeight: 500 }), /sorted/);
  assert.throws(() => validateVisionTrack([{ time: 0, x: -20, y: 0, width: 10, height: 10, confidence: 0.5 }], { sourceWidth: 1000, sourceHeight: 500 }), /inside/);
  assert.throws(() => validateVisionTrack([{ time: 0, x: 0, y: 0, width: 10, height: 10, confidence: 0.5 }], {}), /Source dimensions/);
  const cleaned = validateVisionTrack([{ time: 0, x: 100, y: 50, width: 200, height: 400, confidence: 0.8 }], { sourceWidth: 1000, sourceHeight: 500 });
  assert.deepEqual(cleaned[0], { time: 0, x: 100, y: 50, width: 200, height: 400, confidence: 0.8, visibility: 'BOX_ONLY', landmarks: null });
});

test('detectPeopleInSource aggregates a moving person into one selectable subject', async () => {
  const count = 24;
  let call = 0;
  const detectFrame = async () => {
    const i = call++;
    return { persons: [detection(0.15 + i * 0.02, 0.35, 0.2, 0.55, 0.92)], pose: null };
  };
  const result = await detectPeopleInSource({
    sourcePath: 'mock://clip.mp4', duration: 12, sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT,
    options: { ...pipelineOptions(), detectFrame, frameSource: (layout) => frameSourceOf(layout, count) },
  });
  assert.equal(result.subjects.length, 1);
  assert.equal(result.frames.length, count);
  assert.ok(result.subjects[0].meanConfidence > 0.8);
  assert.equal(result.frames[0].people[0].subjectId, 'P1');
  assert.equal(result.frames[0].people[0].trackingSource, 'automatic_vision');
  assert.equal(result.frames[0].people[0].visibility, 'BOX_ONLY');
});

test('detectPeopleInSource reports multiple people and pose visibility', async () => {
  const count = 12;
  let call = 0;
  const detectFrame = async () => {
    const i = call++;
    const boxA = { x: 0.1 + i * 0.01, y: 0.3, width: 0.2, height: 0.5 };
    if (i % 2 === 0) {
      return { persons: [detection(boxA.x, 0.3, 0.2, 0.5), detection(0.7, 0.35, 0.18, 0.5)], pose: poseFor(boxA) };
    }
    return { persons: [detection(boxA.x, 0.3, 0.2, 0.5)], pose: null };
  };
  const result = await detectPeopleInSource({
    sourcePath: 'mock://clip.mp4', duration: 6, sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT,
    options: { ...pipelineOptions(), detectFrame, frameSource: (layout) => frameSourceOf(layout, count) },
  });
  assert.equal(result.subjects.length, 2);
  const withPose = result.frames[0].people[0];
  assert.equal(withPose.visibility, 'FULL_BODY');
  assert.equal(withPose.poseLandmarks.length, 17);
});

test('trackPerformerInWindow follows the selected performer through gaps and pose envelopes', async () => {
  const count = 24;
  let call = 0;
  const detectFrame = async () => {
    const i = call++;
    if (i >= 10 && i <= 13) return { persons: [], pose: null };
    const t = i / 2;
    const box = { x: 0.28 + 0.012 * t, y: 0.3, width: 0.2, height: 0.5 };
    return { persons: [detection(box.x, box.y, box.width, box.height, 0.9)], pose: poseFor(box) };
  };
  const track = await trackPerformerInWindow({
    sourcePath: 'mock://clip.mp4', start: 0, end: 12, sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT,
    subject: { id: 'P1', label: 'Person 1', meanBox: { x: 0.28, y: 0.3, width: 0.2, height: 0.5 } },
    options: { ...pipelineOptions(), detectFrame, frameSource: (layout) => frameSourceOf(layout, count) },
  });
  assert.equal(track.subjectId, 'P1');
  assert.equal(track.method, 'vision_pose_tracking');
  assert.equal(track.trackingSource, 'automatic_vision');
  assert.ok(track.keyframes.length >= 20);
  assert.ok(track.landmarkFrames >= 15, 'pose landmarks are captured on most frames');
  assert.equal(track.keyframes[0].visibility, 'FULL_BODY');
  assert.ok(Math.abs(track.keyframes[0].x - 0.28 * SOURCE_WIDTH) < SOURCE_WIDTH * 0.06, 'keyframes are in source pixels');
  const last = track.keyframes[track.keyframes.length - 1];
  assert.ok(Math.abs(last.x - (0.28 + 0.012 * 12) * SOURCE_WIDTH) < SOURCE_WIDTH * 0.1, 'the path tracks the walk to the end');
  assert.ok(track.meanConfidence > 0.4);
  assert.equal(track.keyframes[0].landmarks.length, 17);
  const coasted = track.keyframes.filter((point) => point.visibility === 'BOX_ONLY');
  assert.ok(coasted.length >= 2, 'the short occlusion is visible as reduced-quality keyframes, not silence');
});

test('a lost performer is held in place, never switched to another person', async () => {
  const count = 30;
  let call = 0;
  const detectFrame = async () => {
    const i = call++;
    if (i < 8) return { persons: [detection(0.3, 0.3, 0.2, 0.5, 0.9)], pose: null };
    return { persons: [detection(0.75, 0.3, 0.2, 0.5, 0.95)], pose: null };
  };
  const track = await trackPerformerInWindow({
    sourcePath: 'mock://clip.mp4', start: 0, end: 15, sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT,
    subject: { id: 'P1', label: 'Person 1', meanBox: { x: 0.3, y: 0.3, width: 0.2, height: 0.5 } },
    options: { ...pipelineOptions(), detectFrame, frameSource: (layout) => frameSourceOf(layout, count) },
  });
  assert.ok(track.warnings.some((warning) => warning.includes('lost the selected performer')), 'loss must be announced');
  const holds = track.keyframes.filter((point) => point.visibility === 'OCCLUDED');
  assert.ok(holds.length >= 10, 'the remainder of the clip holds the last known position');
  for (const point of holds) {
    assert.ok(Math.abs(point.x - 0.3 * SOURCE_WIDTH) < SOURCE_WIDTH * 0.1, 'held frames must not jump to the other person');
  }
});

test('tracking fails with a clear error when the selected subject never appears', async () => {
  const detectFrame = async () => ({ persons: [detection(0.7, 0.3, 0.2, 0.5, 0.9)], pose: null });
  await assert.rejects(
    () => trackPerformerInWindow({
      sourcePath: 'mock://clip.mp4', start: 0, end: 2, sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT,
      subject: { id: 'P9', label: 'Person 9', meanBox: { x: 0.1, y: 0.3, width: 0.2, height: 0.5 } },
      options: { ...pipelineOptions(), detectFrame, frameSource: (layout) => frameSourceOf(layout, 4) },
    }),
    /was not detected in the selected clip window/,
  );
});

test('vision tracks drive the existing crop planner in all three aspects', () => {
  const raw = [];
  for (let i = 0; i < 11; i++) {
    raw.push({ time: i * 0.5, x: (0.2 + i * 0.04) * SOURCE_WIDTH, y: 0.25 * SOURCE_HEIGHT, width: 0.2 * SOURCE_WIDTH, height: 0.55 * SOURCE_HEIGHT, confidence: 0.85, visibility: 'FULL_BODY' });
  }
  const keyframes = validateVisionTrack(raw, { sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT });
  for (const aspect of ['9:16', '1:1', '16:9']) {
    const plan = generateCropPlan(keyframes, { sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT, aspect, mode: 'full_body_fit' });
    assert.equal(plan.aspect, aspect);
    assert.equal(plan.mode, 'full_body_fit');
    assert.equal(plan.keyframes.length, keyframes.length);
    const parts = aspect.split(':');
    const ratioWidth = Number(parts[0]);
    const ratioHeight = Number(parts[1]);
    assert.ok(Math.abs(plan.cropWidth / plan.cropHeight - ratioWidth / ratioHeight) < 0.02);
  }
});
