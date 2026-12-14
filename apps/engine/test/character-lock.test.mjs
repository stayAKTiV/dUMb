import test from 'node:test';
import assert from 'node:assert/strict';
import { visionOptions, trackPerformerInWindow } from '../src/vision/pipeline.mjs';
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
  return { keypoints: ['nose', 'left_eye', 'right_eye', 'left_ear', 'right_ear', 'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_hip', 'right_hip', 'left_knee', 'right_knee', 'left_ankle'].map((name) => ({ part: name, x: parts[name].x, y: parts[name].y, score: parts[name].score })) };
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

function subjectInCrop(point, cropKeyframe) {
  const insetX = cropKeyframe.width * 0.02;
  const insetY = cropKeyframe.height * 0.02;
  return point.x >= cropKeyframe.x + insetX && point.y >= cropKeyframe.y + insetY
    && point.x + point.width <= cropKeyframe.x + cropKeyframe.width - insetX
    && point.y + point.height <= cropKeyframe.y + cropKeyframe.height - insetY;
}

test('QA-A: the crop window follows a single performer across the frame and keeps them in the safe area', async () => {
  const count = 30;
  let call = 0;
  const detectFrame = async () => {
    const i = call++;
    const t = i / 2;
    const box = { x: 0.08 + 0.046 * t, y: 0.28, width: 0.2, height: 0.52 };
    return { persons: [detection(box.x, box.y, box.width, box.height, 0.92)], pose: poseFor(box) };
  };
  const track = await trackPerformerInWindow({
    sourcePath: 'mock://qa-a.mp4', start: 0, end: 15, sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT,
    subject: { id: 'P1', label: 'Person 1', meanBox: { x: 0.08, y: 0.28, width: 0.2, height: 0.52 } },
    options: { ...pipelineOptions(), detectFrame, frameSource: (layout) => frameSourceOf(layout, count) },
  });
  const keyframes = track.keyframes;
  assert.ok(keyframes.length >= 20);
  const first = keyframes[0];
  const last = keyframes[keyframes.length - 1];
  assert.ok(last.x > first.x + SOURCE_WIDTH * 0.4, 'the crop path follows the performer across the frame');
  assert.ok(keyframes.every((point) => point.x >= 0 && point.x + point.width <= SOURCE_WIDTH));

  const plan = generateCropPlan(keyframes, { sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT, aspect: '9:16', mode: 'full_body_fit' });
  assert.ok(plan.keyframes.length === keyframes.length);
  const cropByTime = new Map(plan.keyframes.map((point) => [point.time, point]));
  let unsafe = 0;
  for (const point of keyframes) {
    const crop = cropByTime.get(point.time);
    assert.ok(crop, 'every tracked keyframe has a crop keyframe');
    if (!subjectInCrop(point, crop)) unsafe += 1;
    assert.equal(crop.subjectInSafeArea, subjectInCrop(point, crop), 'safe-area flag matches geometric containment');
  }
  assert.equal(unsafe, 0, 'a performer fully inside the 16:9 source stays inside the crop');
});

test('QA-B: rapid dance movement is followed without excessive crop jitter', async () => {
  const count = 30;
  let call = 0;
  const detectFrame = async () => {
    const i = call++;
    const t = i / 2;
    const sway = Math.sin(t * 2.4) * 0.09;
    const box = { x: 0.4 + sway, y: 0.26 + Math.sin(t * 1.7) * 0.03, width: 0.2, height: 0.54 };
    return { persons: [detection(box.x, box.y, box.width, box.height, 0.9)], pose: poseFor(box) };
  };
  const track = await trackPerformerInWindow({
    sourcePath: 'mock://qa-b.mp4', start: 0, end: 15, sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT,
    subject: { id: 'P1', label: 'Person 1', meanBox: { x: 0.4, y: 0.26, width: 0.2, height: 0.54 } },
    options: { ...pipelineOptions(), detectFrame, frameSource: (layout) => frameSourceOf(layout, count) },
  });
  const plan = generateCropPlan(track.keyframes, { sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT, aspect: '9:16', mode: 'full_body_fit' });
  const crop = plan.keyframes;
  for (let i = 1; i < crop.length; i++) {
    const elapsed = Math.max(0.04, crop[i].time - crop[i - 1].time);
    const maxStepX = SOURCE_WIDTH * 0.12 * elapsed;
    const maxStepY = SOURCE_HEIGHT * 0.12 * elapsed;
    assert.ok(Math.abs(crop[i].x - crop[i - 1].x) <= maxStepX + 0.51, 'horizontal crop steps stay within the per-second bound');
    assert.ok(Math.abs(crop[i].y - crop[i - 1].y) <= maxStepY + 0.51, 'vertical crop steps stay within the per-second bound');
  }
  const traveled = Math.max(...crop.map((point) => point.x)) - Math.min(...crop.map((point) => point.x));
  assert.ok(traveled > SOURCE_WIDTH * 0.04, 'the crop actually tracks the dancing movement instead of freezing');
});

test('QA-C: tracking keeps the selected performer and never switches to a background dancer', async () => {
  const count = 24;
  let call = 0;
  const detectFrame = async () => {
    const i = call++;
    const t = i / 2;
    const lead = { x: 0.15 + 0.02 * t, y: 0.3, width: 0.2, height: 0.5 };
    const background = { x: 0.68 + 0.004 * t, y: 0.32, width: 0.14, height: 0.42 };
    return { persons: [detection(background.x, background.y, background.width, background.height, 0.95), detection(lead.x, lead.y, lead.width, lead.height, 0.9)], pose: poseFor(lead) };
  };
  const track = await trackPerformerInWindow({
    sourcePath: 'mock://qa-c.mp4', start: 0, end: 12, sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT,
    subject: { id: 'P1', label: 'Person 1', meanBox: { x: 0.15, y: 0.3, width: 0.2, height: 0.5 } },
    options: { ...pipelineOptions(), detectFrame, frameSource: (layout) => frameSourceOf(layout, count) },
  });
  assert.equal(track.subjectId, 'P1');
  for (const point of track.keyframes) {
    if (point.visibility === 'OCCLUDED') continue;
    const relativeX = point.x / SOURCE_WIDTH;
    assert.ok(Math.abs(relativeX - (0.15 + 0.02 * point.time)) < 0.05, 'every tracked keyframe stays on the selected performer');
    assert.ok(Math.abs(relativeX - (0.68 + 0.004 * point.time)) > 0.2, 'the background dancer is never followed');
  }
});

test('QA-D: a long occlusion re-acquires the same performer by continuity and ignores a decoy elsewhere', async () => {
  const count = 34;
  let call = 0;
  const detectFrame = async () => {
    const i = call++;
    const t = i / 2;
    const decoy = { x: 0.75, y: 0.3, width: 0.2, height: 0.5 };
    if (i < 10) {
      const box = { x: 0.3 + 0.012 * t, y: 0.3, width: 0.2, height: 0.5 };
      return { persons: [detection(decoy.x, decoy.y, decoy.width, decoy.height, 0.95), detection(box.x, box.y, box.width, box.height, 0.9)], pose: poseFor(box) };
    }
    if (i <= 17) return { persons: [detection(decoy.x, decoy.y, decoy.width, decoy.height, 0.95)], pose: null };
    const box = { x: 0.3 + 0.012 * t, y: 0.3, width: 0.2, height: 0.5 };
    return { persons: [detection(decoy.x, decoy.y, decoy.width, decoy.height, 0.95), detection(box.x, box.y, box.width, box.height, 0.9)], pose: poseFor(box) };
  };
  const track = await trackPerformerInWindow({
    sourcePath: 'mock://qa-d.mp4', start: 0, end: 17, sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT,
    subject: { id: 'P1', label: 'Person 1', meanBox: { x: 0.3, y: 0.3, width: 0.2, height: 0.5 } },
    options: { ...pipelineOptions(), detectFrame, frameSource: (layout) => frameSourceOf(layout, count) },
  });
  assert.ok(track.warnings.some((warning) => warning.includes('lost the selected performer')), 'the occlusion is announced');
  assert.ok(track.reacquisitions.length >= 1, 'the performer is re-acquired after the occlusion');
  const holds = track.keyframes.filter((point) => point.visibility === 'OCCLUDED');
  assert.ok(holds.length >= 2, 'the occlusion interval holds the last known position');
  for (const point of holds) {
    assert.ok(point.x / SOURCE_WIDTH < 0.55, 'held frames stay near the performer, never at the decoy position');
  }
  const recovered = track.keyframes.filter((point) => point.time >= 9.5 && point.visibility !== 'OCCLUDED');
  assert.ok(recovered.length >= 2, 'tracking resumes after re-acquisition');
  for (const point of recovered) {
    assert.ok(Math.abs(point.x / SOURCE_WIDTH - (0.3 + 0.012 * point.time)) < 0.06, 'post-recovery keyframes follow the original performer path');
  }
});

test('QA-E: edge movement follows the crop to the source boundary and flags impossible framing', () => {
  const keyframes = [];
  for (let i = 0; i < 12; i++) {
    const x = i < 6 ? -0.04 - 0.01 * i : 0.88 + 0.012 * (i - 6);
    keyframes.push({ time: i / 2, x: x * SOURCE_WIDTH, y: 0.28 * SOURCE_HEIGHT, width: 0.2 * SOURCE_WIDTH, height: 0.52 * SOURCE_HEIGHT, confidence: 0.9, visibility: 'FULL_BODY', landmarks: null });
  }
  const plan = generateCropPlan(keyframes, { sourceWidth: SOURCE_WIDTH, sourceHeight: SOURCE_HEIGHT, aspect: '9:16', mode: 'full_body_fit' });
  assert.ok(plan.keyframes.every((point) => point.x >= 0 && point.x + point.width <= SOURCE_WIDTH), 'the crop never leaves the source frame');
  const pinned = plan.keyframes.filter((point, index) => keyframes[index].x < 0);
  assert.ok(pinned.length >= 4 && pinned.every((point) => point.x === 0), 'the crop pins to the left boundary while the subject is off-frame');
  assert.ok(plan.warnings.some((warning) => warning.includes('safe area')), 'off-source intervals are flagged for operator review');
  assert.ok(plan.keyframes.some((point) => point.subjectInSafeArea === false), 'the boundary keyframes are marked unsafe');
});
