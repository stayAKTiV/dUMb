import { makeHumanObservation, validNormalizedBox } from './observations.mjs';

const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));

function center(box) { return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; }

function intersectionOverUnion(a, b) {
  const x = Math.max(a.x, b.x); const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width); const bottom = Math.min(a.y + a.height, b.y + b.height);
  const intersection = Math.max(0, right - x) * Math.max(0, bottom - y);
  const union = a.width * a.height + b.width * b.height - intersection;
  return union > 0 ? intersection / union : 0;
}

function predictedBox(track, timestamp) {
  const visible = track.observations.filter((item) => !item.predicted);
  const last = visible.at(-1);
  const before = visible.at(-2);
  if (!before || timestamp <= last.timestamp) return last.boundingBox;
  const elapsed = last.timestamp - before.timestamp;
  if (elapsed <= 0) return last.boundingBox;
  const old = center(before.boundingBox); const current = center(last.boundingBox);
  const dt = timestamp - last.timestamp;
  const dx = clamp((current.x - old.x) / elapsed * dt, -0.25, 0.25);
  const dy = clamp((current.y - old.y) / elapsed * dt, -0.25, 0.25);
  return {
    x: clamp(last.boundingBox.x + dx), y: clamp(last.boundingBox.y + dy),
    width: last.boundingBox.width, height: last.boundingBox.height,
  };
}

function associationScore(track, detection, timestamp) {
  const predicted = predictedBox(track, timestamp);
  const a = center(predicted); const b = center(detection.boundingBox);
  const distance = Math.hypot(a.x - b.x, a.y - b.y);
  const distanceScore = Math.max(0, 1 - distance / 0.3);
  const overlap = intersectionOverUnion(predicted, detection.boundingBox);
  return { score: overlap * 0.65 + distanceScore * 0.35, distance };
}

function markLost(track, timestamp, maxGapSeconds) {
  const last = track.observations.at(-1);
  const gap = timestamp - track.lastSeen;
  if (gap <= 0 || gap > maxGapSeconds) { track.state = 'lost'; return; }
  if (last.timestamp === timestamp) return;
  const predicted = predictedBox(track, timestamp);
  const confidence = Math.min(0.34, last.confidence * 0.55 ** Math.max(1, Math.ceil(gap)));
  track.observations.push({
    timestamp, trackId: track.trackId, subjectClass: 'person', boundingBox: predicted,
    confidence, visibility: 'lost', source: 'automatic', model: last.model,
    predicted: true, warnings: ['No person detection at this timestamp; the previous position is shown as a decaying prediction.'],
  });
  track.state = 'lost';
}

export function associateDetections(frames, { minDetectionConfidence = 0.15, maxGapSeconds = 1.6, ambiguityMargin = 0.055 } = {}) {
  if (!Array.isArray(frames)) throw new Error('Vision frames must be an array');
  const tracks = [];
  let nextId = 1;
  let previousTimestamp = -Infinity;
  for (const frame of frames) {
    if (!Number.isFinite(frame.time) || frame.time < 0 || frame.time <= previousTimestamp) throw new Error('Vision frame timestamps must increase strictly');
    previousTimestamp = frame.time;
    const detections = (frame.detections ?? []).filter((item) => item?.confidence >= minDetectionConfidence && validNormalizedBox(item.boundingBox));
    for (const track of tracks) {
      if (track.state !== 'terminated' && frame.time - track.lastSeen > maxGapSeconds) {
        track.state = 'terminated';
        track.warnings.push(`Short-term tracking ended after a ${maxGapSeconds.toFixed(2)}s detection gap; a later appearance receives a new track ID.`);
      }
    }
    const active = tracks.filter((track) => track.state !== 'terminated' && frame.time - track.lastSeen <= maxGapSeconds);
    const pairs = [];
    for (const track of active) for (let detectionIndex = 0; detectionIndex < detections.length; detectionIndex++) {
      const score = associationScore(track, detections[detectionIndex], frame.time);
      if (score.score >= 0.18 && score.distance <= 0.3) pairs.push({ track, detectionIndex, ...score });
    }
    const ambiguousTracks = new Set();
    for (const track of active) {
      const options = pairs.filter((pair) => pair.track === track).sort((a, b) => b.score - a.score);
      if (options.length > 1 && options[0].score - options[1].score <= ambiguityMargin) ambiguousTracks.add(track);
    }
    const ambiguousDetections = new Set();
    for (const pair of pairs) {
      const alternatives = pairs.filter((candidate) => candidate.detectionIndex === pair.detectionIndex).sort((a, b) => b.score - a.score);
      if (alternatives.length > 1 && alternatives[0].score - alternatives[1].score <= ambiguityMargin) {
        ambiguousTracks.add(alternatives[0].track);
        ambiguousTracks.add(alternatives[1].track);
        ambiguousDetections.add(pair.detectionIndex);
      }
    }
    const assignedTracks = new Set();
    const assignedDetections = new Set();
    for (const pair of pairs.sort((a, b) => b.score - a.score)) {
      if (ambiguousTracks.has(pair.track) || ambiguousDetections.has(pair.detectionIndex)) continue;
      if (assignedTracks.has(pair.track) || assignedDetections.has(pair.detectionIndex)) continue;
      const observation = makeHumanObservation(detections[pair.detectionIndex], frame.time, pair.track.trackId);
      pair.track.observations.push(observation);
      pair.track.lastSeen = frame.time;
      pair.track.state = 'visible';
      assignedTracks.add(pair.track);
      assignedDetections.add(pair.detectionIndex);
    }
    for (const track of active) {
      if (assignedTracks.has(track)) continue;
      if (ambiguousTracks.has(track)) {
        track.warnings.push(`Identity association became ambiguous near ${frame.time.toFixed(2)}s; tracking was not silently assigned.`);
        track.identityUncertain = true;
      }
      markLost(track, frame.time, maxGapSeconds);
    }
    for (let index = 0; index < detections.length; index++) {
      if (assignedDetections.has(index)) continue;
      const trackId = `person-${nextId++}`;
      const track = { trackId, subjectClass: 'person', observations: [], lastSeen: frame.time, state: 'visible', warnings: [], identityUncertain: ambiguousDetections.has(index) };
      if (ambiguousDetections.has(index)) track.warnings.push(`A detection near ${frame.time.toFixed(2)}s could not be matched confidently to an existing identity.`);
      track.observations.push(makeHumanObservation(detections[index], frame.time, trackId));
      tracks.push(track);
    }
  }
  return tracks.map((track) => {
    const visible = track.observations.filter((item) => !item.predicted);
    const meanConfidence = visible.length ? visible.reduce((sum, item) => sum + item.confidence, 0) / visible.length : 0;
    const warnings = [...new Set([...track.warnings, ...track.observations.flatMap((item) => item.warnings ?? [])])];
    return { trackId: track.trackId, subjectClass: track.subjectClass, state: track.state, identityUncertain: track.identityUncertain, visibleFrames: visible.length, meanConfidence, observations: track.observations, warnings };
  });
}
