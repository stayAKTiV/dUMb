import test from 'node:test';
import assert from 'node:assert/strict';
import { associateDetections, buildObservationCropPlan, makeHumanObservation, poseBodyEnvelope, validNormalizedBox } from '../src/vision/index.mjs';

const detection = (x, confidence = 0.9, y = 0.2) => ({
  confidence,
  boundingBox: { x, y, width: 0.12, height: 0.55 },
  pose: { landmarks: [] },
});

function frame(time, detections) { return { time, detections }; }

test('observation contract rejects invalid coordinates and marks incomplete poses partial', () => {
  assert.equal(validNormalizedBox({ x: 0.1, y: 0.1, width: 0.3, height: 0.4 }), true);
  assert.equal(validNormalizedBox({ x: 0.9, y: 0.1, width: 0.3, height: 0.4 }), false);
  const partial = makeHumanObservation(detection(0.2), 0, 'person-1');
  assert.equal(partial.source, 'automatic');
  assert.equal(partial.subjectClass, 'person');
  assert.equal(partial.visibility, 'partial');
  assert.equal(partial.bodyEnvelope.complete, false);
  assert.equal(partial.pose.landmarks.length, 0);
});

test('full-body envelope uses confident head-to-ankle landmarks and falls back for missing lower body', () => {
  const names = ['nose','left_eye','right_eye','left_ear','right_ear','left_shoulder','right_shoulder','left_elbow','right_elbow','left_wrist','right_wrist','left_hip','right_hip','left_knee','right_knee','left_ankle','right_ankle'];
  const coordinates = [[0.5,0.08],[0.47,0.11],[0.53,0.11],[0.43,0.14],[0.57,0.14],[0.4,0.28],[0.6,0.28],[0.34,0.42],[0.66,0.42],[0.27,0.5],[0.73,0.5],[0.44,0.55],[0.56,0.55],[0.43,0.73],[0.57,0.73],[0.4,0.94],[0.6,0.94]];
  const landmarks = names.map((name, index) => ({ name, x: coordinates[index][0], y: coordinates[index][1], confidence: 0.9 }));
  const box = { x: 0.44, y: 0.08, width: 0.12, height: 0.82 };
  const full = poseBodyEnvelope(box, landmarks);
  assert.equal(full.complete, true);
  assert.deepEqual(Object.fromEntries(Object.entries({ x: full.x, y: full.y, width: full.width, height: full.height }).map(([key, value]) => [key, Number(value.toFixed(4))])), { x: 0.2332, y: 0.0284, width: 0.5336, height: 0.9632 });
  const partial = poseBodyEnvelope(box, landmarks.filter((point) => !point.name.includes('ankle')));
  assert.equal(partial.complete, false);
  assert.deepEqual({ x: partial.x, y: partial.y, width: partial.width, height: partial.height }, box);
});

test('short-term association follows two non-overlapping movers without replacing their IDs', () => {
  const tracks = associateDetections([
    frame(0, [detection(0.1), detection(0.75)]),
    frame(1, [detection(0.24), detection(0.61)]),
    frame(2, [detection(0.38), detection(0.47)]),
    frame(3, [detection(0.52), detection(0.33)]),
  ]);
  assert.equal(tracks.length, 2);
  const leftMover = tracks.find((track) => track.observations[0].boundingBox.x < 0.2);
  const rightMover = tracks.find((track) => track.observations[0].boundingBox.x > 0.7);
  assert.deepEqual(leftMover.observations.map((item) => item.boundingBox.x), [0.1, 0.24, 0.38, 0.52]);
  assert.deepEqual(rightMover.observations.map((item) => item.boundingBox.x), [0.75, 0.61, 0.47, 0.33]);
  assert.ok(tracks.every((track) => track.visibleFrames === 4));
});

test('a short detection gap is visible as lost, then the same short-term ID can recover', () => {
  const [track] = associateDetections([
    frame(0, [detection(0.2)]),
    frame(0.5, []),
    frame(1, [detection(0.23)]),
  ]);
  assert.equal(track.trackId, 'person-1');
  assert.deepEqual(track.observations.map((item) => item.visibility), ['partial', 'lost', 'partial']);
  assert.equal(track.observations[1].predicted, true);
  assert.match(track.observations[1].warnings[0], /No person detection/);
  assert.equal(track.state, 'visible');
});

test('tracks terminate beyond the recovery window and a later appearance starts a new short-term ID', () => {
  const tracks = associateDetections([
    frame(0, [detection(0.2)]),
    frame(1, []),
    frame(2, [detection(0.23)]),
  ]);
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].trackId, 'person-1');
  assert.equal(tracks[0].state, 'terminated');
  assert.ok(tracks[0].warnings.some((warning) => warning.includes('tracking ended')));
  assert.equal(tracks[1].trackId, 'person-2');
  assert.equal(tracks[1].state, 'visible');
});

test('an ambiguous overlap is exposed instead of silently assigning track identity', () => {
  const tracks = associateDetections([
    frame(0, [detection(0.2), detection(0.65)]),
    frame(1, [detection(0.35), detection(0.5)]),
    frame(2, [detection(0.425), detection(0.425)]),
  ]);
  assert.ok(tracks.some((track) => track.identityUncertain));
  assert.ok(tracks.some((track) => track.warnings.some((warning) => warning.includes('ambiguous'))));
});

test('confidence-aware crop holds the last reliable framing through uncertain/lost observations', () => {
  const [track] = associateDetections([
    frame(0, [detection(0.15)]),
    frame(1, [detection(0.65, 0.2)]),
  ]);
  const plan = buildObservationCropPlan(track, { sourceWidth: 1920, sourceHeight: 1080, aspect: '9:16', mode: 'full_body_follow' });
  assert.equal(plan.mode, 'full_body_follow');
  assert.equal(plan.source, 'automatic');
  assert.equal(plan.trackId, track.trackId);
  assert.ok(plan.keyframes.length >= 2);
  assert.ok(plan.keyframes[1].x < 800, 'low-confidence detection must not chase the subject across the frame');
  assert.ok(plan.warnings.some((warning) => warning.includes('held the last reliable position')));
});

test('performer-follow uses direction of travel while full-body-follow preserves a wider pose envelope', () => {
  const [track] = associateDetections([
    frame(0, [detection(0.15, 0.9)]),
    frame(1, [detection(0.25, 0.9)]),
    frame(2, [detection(0.35, 0.9)]),
  ]);
  const full = buildObservationCropPlan(track, { sourceWidth: 1920, sourceHeight: 1080, aspect: '9:16', mode: 'full_body_follow' });
  const performer = buildObservationCropPlan(track, { sourceWidth: 1920, sourceHeight: 1080, aspect: '9:16', mode: 'performer_follow' });
  assert.ok(performer.keyframes[2].x > full.keyframes[2].x);
  assert.ok(performer.keyframes.every((keyframe) => [keyframe.time, keyframe.x, keyframe.y, keyframe.width, keyframe.height].every(Number.isFinite)));
  assert.deepEqual(performer.keyframes.map((keyframe) => keyframe.time), [0, 1, 2]);
  assert.ok(full.cropHeight >= performer.cropHeight);
  assert.throws(() => buildObservationCropPlan(track, { sourceWidth: 1920, sourceHeight: 1080, aspect: '9:16', mode: 'automatic_composition' }), /Unsupported automatic framing mode/);
});

test('framing reports when the movement limit leaves the tracked subject outside a smoothed crop', () => {
  const track = {
    trackId: 'person-fast', warnings: [], observations: [
      { timestamp: 0, confidence: 0.9, visibility: 'visible', boundingBox: { x: 0.05, y: 0.2, width: 0.12, height: 0.55 } },
      { timestamp: 0.5, confidence: 0.9, visibility: 'visible', boundingBox: { x: 0.38, y: 0.2, width: 0.12, height: 0.55 } },
    ],
  };
  const plan = buildObservationCropPlan(track, { sourceWidth: 1920, sourceHeight: 1080, aspect: '9:16', mode: 'full_body_follow' });
  assert.ok(plan.warnings.some((warning) => warning.includes('smoothed crop no longer contains the tracked subject')));
});
