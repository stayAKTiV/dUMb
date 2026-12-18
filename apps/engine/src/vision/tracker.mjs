// Deterministic multi-person tracker: predicted-center gating with IoU + distance
// costs, greedy one-to-one assignment, constant-velocity motion, occlusion hold
// windows and explicit ambiguity flags. Pure logic; no model or media dependency.
export const DEFAULT_TRACKER_OPTIONS = Object.freeze({
  maxMissedFrames: 5,           // frames a track may stay unmatched before it is dropped
  minDetectionConfidence: 0.3,  // below this a detection cannot start a track
  minHitsToConfirm: 2,          // frames before a tentative track is treated as established
  iouGate: 0.05,                // minimum IoU with the predicted box to be matchable
  maxCenterDriftPerSecond: 0.22,// normalized-frame units per second of center travel allowed by the gate
  ambiguityMargin: 0.12,        // second-best cost within this margin of the best flags ambiguity
  velocityDamping: 0.7,         // constant-velocity smoothing factor
  boxSmoothing: 0.5,            // matched-box low-pass factor (0 = keep previous, 1 = snap to detection)
  confidenceEma: 0.45,          // confidence smoothing factor
});

function iou(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  if (intersection <= 0) return 0;
  return intersection / (a.width * a.height + b.width * b.height - intersection);
}

function centerOf(box) { return { cx: box.x + box.width / 2, cy: box.y + box.height / 2 }; }

function clampBoxToFrame(box) {
  const left = Math.max(0, Math.min(1, box.x));
  const top = Math.max(0, Math.min(1, box.y));
  const right = Math.max(0, Math.min(1, box.x + box.width));
  const bottom = Math.max(0, Math.min(1, box.y + box.height));
  return { x: left, y: top, width: Math.max(0.001, right - left), height: Math.max(0.001, bottom - top) };
}

export function boxCenterDistance(a, b) {
  const ca = centerOf(a);
  const cb = centerOf(b);
  return Math.hypot(ca.cx - cb.cx, ca.cy - cb.cy) / Math.SQRT2;
}

export class MultiPersonTracker {
  constructor(options = {}) {
    this.options = { ...DEFAULT_TRACKER_OPTIONS, ...options };
    this.tracks = [];
    this.nextId = 1;
    this.lastTime = null;
  }

  // Advances the tracker to the given timestamp with the frame's person detections
  // and returns a snapshot of all live tracks (including tracks marked LOST this
  // frame, which are removed afterwards).
  step(time, detections) {
    if (!Number.isFinite(time) || time < 0) throw new Error('Frame time must be a non-negative number');
    const opts = this.options;
    const dt = this.lastTime === null ? 1 / 25 : Math.min(2, Math.max(0.01, time - this.lastTime));
    this.lastTime = time;

    for (const track of this.tracks) {
      track.box = clampBoxToFrame({ ...track.box, x: track.box.x + track.vx * dt, y: track.box.y + track.vy * dt });
      track.ambiguous = false;
    }

    const pairs = [];
    for (const track of this.tracks) {
      let best = null;
      let second = Infinity;
      detections.forEach((detection, detIndex) => {
        const distance = boxCenterDistance(track.box, detection.box);
        const overlap = iou(track.box, detection.box);
        if (overlap < opts.iouGate && distance > opts.maxCenterDriftPerSecond * dt * 1.5) return;
        const cost = (1 - overlap) * 0.65 + Math.min(1, distance) * 0.35;
        if (!best || cost < best.cost) { second = best ? best.cost : Infinity; best = { detIndex, cost }; }
        else if (cost < second) second = cost;
      });
      if (best) pairs.push({ track, detIndex: best.detIndex, cost: best.cost, second });
    }

    pairs.sort((a, b) => a.cost - b.cost);
    const usedTracks = new Set();
    const usedDetections = new Set();
    for (const pair of pairs) {
      if (usedTracks.has(pair.track) || usedDetections.has(pair.detIndex)) continue;
      usedTracks.add(pair.track);
      usedDetections.add(pair.detIndex);
      const detection = detections[pair.detIndex];
      const track = pair.track;
      const detCenter = centerOf(detection.box);
      const prevCenter = centerOf(track.box);
      const dtSafe = Math.max(0.01, dt);
      track.vx = opts.velocityDamping * track.vx + (1 - opts.velocityDamping) * ((detCenter.cx - prevCenter.cx) / dtSafe);
      track.vy = opts.velocityDamping * track.vy + (1 - opts.velocityDamping) * ((detCenter.cy - prevCenter.cy) / dtSafe);
      track.box = clampBoxToFrame({
        x: track.box.x + (detection.box.x - track.box.x) * (1 - opts.boxSmoothing),
        y: track.box.y + (detection.box.y - track.box.y) * (1 - opts.boxSmoothing),
        width: track.box.width + (detection.box.width - track.box.width) * (1 - opts.boxSmoothing),
        height: track.box.height + (detection.box.height - track.box.height) * (1 - opts.boxSmoothing),
      });
      track.confidence = opts.confidenceEma * track.confidence + (1 - opts.confidenceEma) * detection.confidence;
      track.hits += 1;
      track.missed = 0;
      track.lastTime = time;
      track.state = track.hits >= opts.minHitsToConfirm ? 'ACTIVE' : 'TENTATIVE';
      track.ambiguous = Number.isFinite(pair.second) && (pair.second - pair.cost) < opts.ambiguityMargin;
    }

    for (const track of this.tracks) {
      if (usedTracks.has(track)) continue;
      track.missed += 1;
      track.confidence *= 0.9;
      track.vx *= 0.6;
      track.vy *= 0.6;
      track.state = track.missed > opts.maxMissedFrames ? 'LOST' : 'OCCLUDED';
    }

    detections.forEach((detection, detIndex) => {
      if (usedDetections.has(detIndex)) return;
      if (detection.confidence < opts.minDetectionConfidence) return;
      const id = this.nextId;
      this.nextId += 1;
      this.tracks.push({
        id,
        box: { ...detection.box },
        vx: 0, vy: 0,
        confidence: detection.confidence,
        hits: 1, missed: 0, lastTime: time,
        state: 'TENTATIVE', ambiguous: false,
      });
    });

    const snapshot = this.tracks.map((track) => ({ ...track, box: { ...track.box } }));
    this.tracks = this.tracks.filter((track) => track.state !== 'LOST');
    return snapshot;
  }
}
