import { randomUUID } from 'node:crypto';

export const VISION_CONTRACT_VERSION = 1;

// COCO-17 keypoint order produced by the pose estimator.
export const POSE_KEYPOINTS = Object.freeze([
  'nose', 'left_eye', 'right_eye', 'left_ear', 'right_ear',
  'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow',
  'left_wrist', 'right_wrist', 'left_hip', 'right_hip',
  'left_knee', 'right_knee', 'left_ankle', 'right_ankle',
]);

function clamp01(value) { return Math.max(0, Math.min(1, value)); }

function rounded(value, places = 5) {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

export function normalizeKeypointName(name) {
  const snake = String(name ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return POSE_KEYPOINTS.includes(snake) ? snake : snake || 'unknown';
}

export function validateNormalizedBox(box, label = 'box') {
  if (!box || typeof box !== 'object') throw new Error(label + ' is missing');
  const { x, y, width, height } = box;
  if (![x, y, width, height].every(Number.isFinite)) throw new Error(label + ' coordinates must be finite numbers');
  if (width <= 0 || height <= 0) throw new Error(label + ' must have positive width and height');
  if (x < -0.001 || y < -0.001 || x + width > 1.001 || y + height > 1.001) throw new Error(label + ' must fit inside the normalized frame');
  return { x: Math.max(0, rounded(x)), y: Math.max(0, rounded(y)), width: rounded(width), height: rounded(height) };
}

// Creates one validated integration-contract detection record. Boxes are normalized
// (0..1) to the source frame; timestamps are seconds from source start.
export function createVisionDetection({ time, box, confidence, subjectClass = 'person', pose = null, trackingSource }) {
  if (!Number.isFinite(time) || time < 0) throw new Error('Detection time must be a non-negative number');
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('Detection confidence must be between 0 and 1');
  if (subjectClass !== 'person') throw new Error('Unsupported subject class: ' + subjectClass);
  const normalizedBox = validateNormalizedBox(box, 'Detection box');
  let landmarks = null;
  let visibility = 'BOX_ONLY';
  let coverage = 0;
  if (pose) {
    landmarks = (pose.landmarks ?? []).map((point) => ({
      name: normalizeKeypointName(point.name),
      x: clamp01(rounded(point.x)),
      y: clamp01(rounded(point.y)),
      score: clamp01(Number(point.score ?? 0)),
    }));
    coverage = Number.isFinite(pose.coverage)
      ? pose.coverage
      : landmarks.filter((point) => point.score >= 0.3).length / POSE_KEYPOINTS.length;
    visibility = coverage >= 13 / POSE_KEYPOINTS.length ? 'FULL_BODY' : coverage >= 5 / POSE_KEYPOINTS.length ? 'PARTIAL' : 'BOX_ONLY';
  }
  return {
    key: randomUUID(),
    contractVersion: VISION_CONTRACT_VERSION,
    time: rounded(time, 3),
    subjectClass,
    box: normalizedBox,
    confidence: rounded(clamp01(confidence), 4),
    visibility,
    poseCoverage: rounded(coverage, 3),
    poseLandmarks: landmarks,
    trackingSource: trackingSource ?? 'automatic_vision',
  };
}

// Body-aware bounding envelope: union of the visible keypoint extent (padded) and
// the detector box, so raised arms or a wide stance widen the envelope while a
// partial pose falls back to the detector box with reduced quality.
export function bodyEnvelopeFromPose(pose, fallbackBox, options = {}) {
  const opts = { minKeypointScore: 0.3, minVisibleKeypoints: 5, padding: 0.06, ...options };
  const landmarks = (pose?.landmarks ?? [])
    .map((point) => ({ name: normalizeKeypointName(point.name), x: Number(point.x), y: Number(point.y), score: Number(point.score ?? 0) }))
    .filter((point) => POSE_KEYPOINTS.includes(point.name));
  const visible = landmarks.filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y) && point.score >= opts.minKeypointScore);
  // Detector and tracker boxes can sit a fraction outside the normalized frame
  // (velocity extrapolation, model box rounding); clamp them before validation.
  const fallbackLeft = clamp01(fallbackBox.x);
  const fallbackTop = clamp01(fallbackBox.y);
  const fallbackRight = clamp01(fallbackBox.x + fallbackBox.width);
  const fallbackBottom = clamp01(fallbackBox.y + fallbackBox.height);
  const fallback = validateNormalizedBox(
    { x: fallbackLeft, y: fallbackTop, width: fallbackRight - fallbackLeft, height: fallbackBottom - fallbackTop },
    'Fallback box',
  );
  if (visible.length < opts.minVisibleKeypoints) {
    return { box: fallback, coverage: visible.length / POSE_KEYPOINTS.length, quality: 'BOX_ONLY', visibleKeypoints: visible.length, landmarks };
  }
  const xs = visible.map((point) => point.x);
  const ys = visible.map((point) => point.y);
  const padX = Math.max(0.01, (Math.max(...xs) - Math.min(...xs)) * opts.padding);
  const padY = Math.max(0.01, (Math.max(...ys) - Math.min(...ys)) * opts.padding);
  const extent = {
    x: Math.min(...xs) - padX,
    y: Math.min(...ys) - padY,
    width: (Math.max(...xs) - Math.min(...xs)) + 2 * padX,
    height: (Math.max(...ys) - Math.min(...ys)) + 2 * padY,
  };
  // Clamp the keypoint extent to the normalized frame: keypoints are clamped
  // individually elsewhere, but padding around frame-edge keypoints can push the
  // raw envelope slightly outside 0..1.
  const extentLeft = clamp01(extent.x);
  const extentTop = clamp01(extent.y);
  const extentRight = clamp01(extent.x + extent.width);
  const extentBottom = clamp01(extent.y + extent.height);
  const hasExtent = extentRight - extentLeft > 0 && extentBottom - extentTop > 0;
  const left = hasExtent ? Math.min(extentLeft, fallback.x) : fallback.x;
  const top = hasExtent ? Math.min(extentTop, fallback.y) : fallback.y;
  const right = hasExtent ? Math.max(extentRight, fallback.x + fallback.width) : fallback.x + fallback.width;
  const bottom = hasExtent ? Math.max(extentBottom, fallback.y + fallback.height) : fallback.y + fallback.height;
  const box = validateNormalizedBox({ x: left, y: top, width: right - left, height: bottom - top }, 'Body envelope');
  const coverage = visible.length / POSE_KEYPOINTS.length;
  return {
    box,
    coverage,
    quality: visible.length >= 13 ? 'FULL_BODY' : 'PARTIAL',
    visibleKeypoints: visible.length,
    landmarks,
  };
}

// Validates a timestamped tracking path in source pixel units before it reaches
// the crop planner.
export function validateVisionTrack(keyframes, { sourceWidth, sourceHeight } = {}) {
  if (!Number.isInteger(sourceWidth) || !Number.isInteger(sourceHeight) || sourceWidth < 2 || sourceHeight < 2) {
    throw new Error('Source dimensions are required to validate a vision track');
  }
  if (!Array.isArray(keyframes) || keyframes.length === 0) throw new Error('A vision track must contain at least one keyframe');
  const cleaned = [];
  let previousTime = -1;
  for (const point of keyframes) {
    if (![point?.time, point?.x, point?.y, point?.width, point?.height, point?.confidence].every(Number.isFinite)) {
      throw new Error('Vision track keyframes must contain finite numbers');
    }
    if (point.width <= 0 || point.height <= 0) throw new Error('Vision track keyframe boxes must be positive');
    if (point.confidence < 0 || point.confidence > 1) throw new Error('Vision track confidence must be between 0 and 1');
    if (point.time < previousTime) throw new Error('Vision track keyframes must be sorted by time');
    previousTime = point.time;
    const normalized = validateNormalizedBox({ x: point.x / sourceWidth, y: point.y / sourceHeight, width: point.width / sourceWidth, height: point.height / sourceHeight }, 'Vision track box');
    cleaned.push({
      time: Math.round(point.time * 1000) / 1000,
      x: Math.round(normalized.x * sourceWidth * 100) / 100,
      y: Math.round(normalized.y * sourceHeight * 100) / 100,
      width: Math.round(normalized.width * sourceWidth * 100) / 100,
      height: Math.round(normalized.height * sourceHeight * 100) / 100,
      confidence: Math.round(point.confidence * 1000) / 1000,
      visibility: point.visibility ?? 'BOX_ONLY',
      landmarks: point.landmarks ?? null,
    });
  }
  return cleaned;
}
