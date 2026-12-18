const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));

export function validNormalizedBox(box) {
  return Boolean(box && [box.x, box.y, box.width, box.height].every(Number.isFinite)
    && box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0
    && box.x + box.width <= 1.0001 && box.y + box.height <= 1.0001);
}

export function poseBodyEnvelope(boundingBox, landmarks, { landmarkThreshold = 0.2 } = {}) {
  const visible = (landmarks ?? []).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y) && (point.confidence ?? 0) >= landmarkThreshold);
  const ankles = visible.filter((point) => point.name === 'left_ankle' || point.name === 'right_ankle');
  const hips = visible.filter((point) => point.name === 'left_hip' || point.name === 'right_hip');
  const complete = visible.length >= 14 && ankles.length === 2 && hips.length === 2;
  if (!complete) return { ...boundingBox, complete: false, visibleLandmarks: visible.length };
  const paddingX = Math.max(0.006, (Math.max(...visible.map((point) => point.x)) - Math.min(...visible.map((point) => point.x))) * 0.08);
  const paddingY = Math.max(0.006, (Math.max(...visible.map((point) => point.y)) - Math.min(...visible.map((point) => point.y))) * 0.06);
  const x = clamp(Math.min(...visible.map((point) => point.x)) - paddingX);
  const y = clamp(Math.min(...visible.map((point) => point.y)) - paddingY);
  const right = clamp(Math.max(...visible.map((point) => point.x)) + paddingX);
  const bottom = clamp(Math.max(...visible.map((point) => point.y)) + paddingY);
  const landmarksBox = { x, y, width: Math.max(0.001, right - x), height: Math.max(0.001, bottom - y) };
  const unionX = Math.min(landmarksBox.x, boundingBox.x);
  const unionY = Math.min(landmarksBox.y, boundingBox.y);
  const unionRight = Math.max(landmarksBox.x + landmarksBox.width, boundingBox.x + boundingBox.width);
  const unionBottom = Math.max(landmarksBox.y + landmarksBox.height, boundingBox.y + boundingBox.height);
  return { x: unionX, y: unionY, width: unionRight - unionX, height: unionBottom - unionY, complete: true, visibleLandmarks: visible.length };
}

export function makeHumanObservation(detection, timestamp, trackId, { modelId = 'MoveNet.MultiPose.Lightning', source = 'automatic' } = {}) {
  if (!Number.isFinite(timestamp) || timestamp < 0) throw new Error('Observation timestamp must be non-negative');
  if (!validNormalizedBox(detection.boundingBox)) throw new Error('Detection bounding box must use normalized source-frame coordinates');
  const confidence = clamp(Number.isFinite(detection.confidence) ? detection.confidence : 0);
  const landmarks = (detection.pose?.landmarks ?? []).map((point, index) => ({
    name: String(point.name ?? `landmark_${index}`),
    x: clamp(Number.isFinite(point.x) ? point.x : 0),
    y: clamp(Number.isFinite(point.y) ? point.y : 0),
    confidence: clamp(Number.isFinite(point.confidence) ? point.confidence : 0),
  }));
  const bodyEnvelope = poseBodyEnvelope(detection.boundingBox, landmarks);
  const landmarkCoverage = landmarks.filter((point) => point.confidence >= 0.2).length / Math.max(1, landmarks.length);
  const adjustedConfidence = clamp(confidence * (bodyEnvelope.complete ? 1 : Math.max(0.55, 0.55 + landmarkCoverage * 0.25)));
  const closeToEdge = detection.boundingBox.x < 0.015 || detection.boundingBox.y < 0.015
    || detection.boundingBox.x + detection.boundingBox.width > 0.985 || detection.boundingBox.y + detection.boundingBox.height > 0.985;
  const visibility = bodyEnvelope.complete && !closeToEdge ? 'visible' : 'partial';
  return {
    timestamp,
    trackId,
    subjectClass: 'person',
    boundingBox: detection.boundingBox,
    bodyEnvelope,
    confidence: adjustedConfidence,
    visibility,
    pose: { landmarks },
    source,
    model: modelId,
    predicted: false,
    ...(closeToEdge ? { warnings: ['Subject is close to the source-frame boundary; full-body framing may be impossible.'] } : {}),
  };
}
