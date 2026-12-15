import { generateCropPlan } from '../core.mjs';

const MODES = new Set(['full_body_follow', 'performer_follow']);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function pixelBox(observation, sourceWidth, sourceHeight, mode) {
  const box = observation.bodyEnvelope?.complete ? observation.bodyEnvelope : observation.boundingBox;
  let x = box.x * sourceWidth; let y = box.y * sourceHeight;
  let width = box.width * sourceWidth; let height = box.height * sourceHeight;
  if (mode === 'performer_follow') {
    const previous = observation._previousReliable;
    if (previous) {
      const dt = Math.max(0.1, observation.timestamp - previous.time);
      const dx = ((x + width / 2) - (previous.x + previous.width / 2)) / dt;
      const dy = ((y + height / 2) - (previous.y + previous.height / 2)) / dt;
      const leadX = clamp(dx * 0.18, -width * 0.24, width * 0.24);
      const leadY = clamp(dy * 0.1, -height * 0.14, height * 0.14);
      x += leadX; y += leadY;
    }
  }
  return { x, y, width, height };
}

export function buildObservationCropPlan(track, { sourceWidth, sourceHeight, aspect = '9:16', mode = 'full_body_follow' } = {}) {
  if (!MODES.has(mode)) throw new Error(`Unsupported automatic framing mode: ${mode}`);
  if (!track || !Array.isArray(track.observations) || !track.observations.length) throw new Error('Selected automatic track has no observations');
  const observations = track.observations.slice().sort((a, b) => a.timestamp - b.timestamp);
  let previousReliable = null;
  const points = [];
  const extraWarnings = new Set(track.warnings ?? []);
  for (const observation of observations) {
    if (!Number.isFinite(observation.timestamp) || observation.timestamp < 0) throw new Error('Tracking observation has an invalid timestamp');
    // MoveNet's pose score is conservative; observation confidence also includes a
    // landmark-coverage penalty. The detector's raw admission floor is 0.15.
    const reliable = !observation.predicted && ['visible', 'partial'].includes(observation.visibility) && observation.confidence >= 0.12;
    if (reliable) {
      const copy = { ...observation, _previousReliable: previousReliable };
      const box = pixelBox(copy, sourceWidth, sourceHeight, mode);
      const x = clamp(box.x, 0, sourceWidth - 1);
      const y = clamp(box.y, 0, sourceHeight - 1);
      const width = Math.max(1, Math.min(box.width, sourceWidth - x));
      const height = Math.max(1, Math.min(box.height, sourceHeight - y));
      const point = { time: observation.timestamp, x, y, width, height, confidence: observation.confidence };
      points.push(point);
      previousReliable = point;
      if (observation.visibility === 'partial') extraWarnings.add('Partial pose: full-body framing uses the visible detector bounds and may omit occluded or out-of-frame limbs.');
      if (observation.warnings?.length) observation.warnings.forEach((warning) => extraWarnings.add(warning));
    } else if (previousReliable) {
      points.push({ ...previousReliable, time: observation.timestamp, confidence: Math.min(0.34, observation.confidence ?? 0.2) });
      extraWarnings.add('Tracking confidence fell or the subject was lost; the camera held the last reliable position instead of chasing uncertainty.');
    }
  }
  if (!points.length) throw new Error('No reliable subject observations are available for crop planning');
  const plan = generateCropPlan(points, {
    sourceWidth, sourceHeight, aspect,
    margin: mode === 'full_body_follow' ? 1.4 : 1.3,
    smoothing: mode === 'full_body_follow' ? 0.24 : 0.34,
    mode,
  });
  for (const point of points) {
    const keyframe = plan.keyframes.find((item) => Math.abs(item.time - point.time) <= 0.001);
    if (!keyframe) continue;
    const outside = point.x < keyframe.x - 1 || point.y < keyframe.y - 1 || point.x + point.width > keyframe.x + keyframe.width + 1 || point.y + point.height > keyframe.y + keyframe.height + 1;
    if (outside) extraWarnings.add(`At ${point.time.toFixed(2)}s, the smoothed crop no longer contains the tracked subject; review framing or use manual tracking.`);
  }
  const edgeClipped = observations.some((item) => item.boundingBox && (item.boundingBox.x <= 0.01 || item.boundingBox.y <= 0.01 || item.boundingBox.x + item.boundingBox.width >= 0.99 || item.boundingBox.y + item.boundingBox.height >= 0.99));
  if (edgeClipped) extraWarnings.add('The subject touches the source-frame edge; the complete body cannot be preserved at this timestamp.');
  return { ...plan, warnings: [...new Set([...plan.warnings, ...extraWarnings])], source: 'automatic', trackId: track.trackId, mode };
}
