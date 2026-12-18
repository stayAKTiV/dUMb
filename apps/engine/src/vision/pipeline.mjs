import { resolve } from 'node:path';
import { readChunks } from '../media.mjs';
import { bodyEnvelopeFromPose, createVisionDetection, normalizeKeypointName, validateNormalizedBox } from './contract.mjs';
import { boxCenterDistance, MultiPersonTracker } from './tracker.mjs';
import { detectVisionFrame, getVisionRuntime } from './runtime.mjs';

// Resource controls are configurable so long videos stay CPU- and memory-friendly.
export function visionOptions(overrides = {}) {
  const env = process.env;
  const number = (raw, fallback, min, max) => {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
  };
  return {
    sampleFps: number(overrides.sampleFps ?? env.DUMB_VISION_SAMPLE_FPS, 1, 0.1, 4),
    trackFps: number(overrides.trackFps ?? env.DUMB_VISION_TRACK_FPS, 4, 0.5, 8),
    inputWidth: Math.round(number(overrides.inputWidth ?? env.DUMB_VISION_INPUT_WIDTH, 224, 96, 480)),
    objectConfidence: number(overrides.objectConfidence ?? env.DUMB_VISION_OBJECT_CONFIDENCE, 0.25, 0.05, 0.9),
    maxFrames: Math.round(number(env.DUMB_VISION_MAX_FRAMES, 1800, 24, 7200)),
    maxMissedFrames: Math.round(number(env.DUMB_VISION_MAX_MISSED, 5, 0, 30)),
    backend: (env.DUMB_VISION_BACKEND || '').trim() || undefined,
  };
}

function evenFrameHeight(width, sourceWidth, sourceHeight) {
  const raw = (sourceHeight / sourceWidth) * width;
  return Math.max(2, Math.round(raw / 2) * 2);
}

function rgbDecodeArgs(sourcePath, layout) {
  return ['-hide_banner', '-loglevel', 'error',
    ...(layout.start > 0 ? ['-ss', String(layout.start)] : []),
    '-i', resolve(sourcePath),
    ...(layout.duration > 0 ? ['-t', String(layout.duration)] : []),
    '-map', '0:v:0',
    '-vf', 'fps=' + layout.fps + ',scale=' + layout.width + ':' + layout.height + ':flags=area,format=rgb24',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'];
}

async function* decodeRgbFrames(sourcePath, layout, { timeoutMs = 10 * 60_000, signal } = {}) {
  const frameBytes = layout.width * layout.height * 3;
  let carry = Buffer.alloc(0);
  for await (const chunk of readChunks('ffmpeg', rgbDecodeArgs(sourcePath, layout), { timeoutMs, signal })) {
    const combined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let offset = 0;
    while (combined.length - offset >= frameBytes) {
      yield combined.subarray(offset, offset + frameBytes);
      offset += frameBytes;
    }
    carry = Buffer.from(combined.subarray(offset));
  }
  if (carry.length) throw new Error('FFmpeg returned a truncated video frame (' + carry.length + ' of ' + frameBytes + ' bytes)');
}

function iouOf(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  if (intersection <= 0) return 0;
  return intersection / (a.width * a.height + b.width * b.height - intersection);
}

function poseInputBox(pose, inputWidth, inputHeight) {
  const raw = pose?.boxRaw;
  if (Array.isArray(raw) && raw.length === 4 && raw.every(Number.isFinite) && raw[2] > 0 && raw[3] > 0) {
    return { x: raw[0], y: raw[1], width: raw[2], height: raw[3] };
  }
  const visible = (pose?.keypoints ?? []).filter((kp) => Number.isFinite(kp?.x) && Number.isFinite(kp?.y) && Number(kp?.score ?? 0) >= 0.3);
  if (!visible.length) return null;
  const xs = visible.map((kp) => kp.x / inputWidth);
  const ys = visible.map((kp) => kp.y / inputHeight);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

function normalizedLandmarks(pose, inputWidth, inputHeight) {
  return (pose?.keypoints ?? [])
    .filter((kp) => kp && typeof kp.part === 'string' && Number.isFinite(kp.x) && Number.isFinite(kp.y))
    .map((kp) => ({
      name: normalizeKeypointName(kp.part),
      x: kp.x / inputWidth,
      y: kp.y / inputHeight,
      score: Number.isFinite(kp.score) ? kp.score : 0.5,
    }));
}

function attachPoseToBox(pose, box, inputWidth, inputHeight) {
  if (!pose) return null;
  const poseBox = poseInputBox(pose, inputWidth, inputHeight);
  if (!poseBox || iouOf(poseBox, box) < 0.08) return null;
  return { landmarks: normalizedLandmarks(pose, inputWidth, inputHeight) };
}

// Pass 1: sample the whole source, detect people (multiple per frame) and
// aggregate them into selectable performer subjects with stable ids.
export async function detectPeopleInSource({ sourcePath, duration, sourceWidth, sourceHeight, signal, onProgress = () => {}, options }) {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Source duration must be positive to sample frames');
  if (!Number.isInteger(sourceWidth) || !Number.isInteger(sourceHeight)) throw new Error('Source dimensions are required');
  const opts = options ?? visionOptions();
  const runtime = opts.runtime ?? await getVisionRuntime(opts);
  onProgress({ stage: 'ANALYSING', progress: 12, message: 'Vision model runtime is ready; decoding sampled frames.' });
  const sampleFps = Math.min(opts.sampleFps, Math.max(0.1, opts.maxFrames / Math.max(1, duration)));
  const inputWidth = opts.inputWidth;
  const inputHeight = evenFrameHeight(inputWidth, sourceWidth, sourceHeight);
  const layout = { start: 0, duration, fps: sampleFps, width: inputWidth, height: inputHeight };
  const frameStream = opts.frameSource ? opts.frameSource({ fps: sampleFps, width: inputWidth, height: inputHeight, start: 0, duration }) : decodeRgbFrames(sourcePath, layout, { signal });
  const detectFrame = opts.detectFrame ?? ((buffer) => detectVisionFrame(runtime, buffer, inputWidth, inputHeight));
  const tracker = new MultiPersonTracker(opts.maxMissedFrames === undefined ? {} : { maxMissedFrames: opts.maxMissedFrames });
  const frames = [];
  const subjectStats = new Map();
  const expectedFrames = Math.max(1, Math.round(duration * sampleFps));
  let index = 0;
  for await (const rawFrame of frameStream) {
    const time = Math.min(duration, index / sampleFps);
    const { persons, pose } = await detectFrame(rawFrame);
    const tracked = tracker.step(time, persons.map((person) => ({ box: person.box, confidence: person.confidence })));
    const people = [];
    for (const entry of tracked) {
      const attached = attachPoseToBox(pose, entry.box, inputWidth, inputHeight);
      const envelope = attached ? bodyEnvelopeFromPose({ landmarks: attached.landmarks }, entry.box) : null;
      const detection = createVisionDetection({
        time,
        box: entry.box,
        confidence: entry.confidence,
        subjectClass: 'person',
        pose: attached ? { landmarks: envelope.landmarks, coverage: envelope.coverage } : null,
        trackingSource: 'automatic_vision',
      });
      people.push({ subjectId: 'P' + entry.id, state: entry.state, ambiguous: entry.ambiguous, ...detection });
      const stats = subjectStats.get(entry.id) ?? { id: entry.id, firstSeen: time, lastSeen: time, frames: 0, confidenceSum: 0, boxSum: { x: 0, y: 0, width: 0, height: 0 } };
      stats.firstSeen = Math.min(stats.firstSeen, time);
      stats.lastSeen = Math.max(stats.lastSeen, time);
      stats.frames += 1;
      stats.confidenceSum += entry.confidence;
      stats.boxSum.x += entry.box.x;
      stats.boxSum.y += entry.box.y;
      stats.boxSum.width += entry.box.width;
      stats.boxSum.height += entry.box.height;
      subjectStats.set(entry.id, stats);
    }
    frames.push({ time: Math.round(time * 1000) / 1000, people });
    index += 1;
    onProgress({ stage: 'ANALYSING', progress: 12 + Math.min(70, (index / expectedFrames) * 70), message: 'Analyzed ' + index + ' sampled frame(s) for people and pose.' });
  }
  if (!frames.length) throw new Error('No decodable video frames were found for people detection');
  const subjects = [...subjectStats.values()]
    .map((stats, position) => ({
      id: 'P' + stats.id,
      label: 'Person ' + (position + 1),
      firstSeen: Math.round(stats.firstSeen * 100) / 100,
      lastSeen: Math.round(stats.lastSeen * 100) / 100,
      frames: stats.frames,
      meanConfidence: Math.round((stats.confidenceSum / stats.frames) * 1000) / 1000,
      meanBox: {
        x: Math.round((stats.boxSum.x / stats.frames) * 10000) / 10000,
        y: Math.round((stats.boxSum.y / stats.frames) * 10000) / 10000,
        width: Math.round((stats.boxSum.width / stats.frames) * 10000) / 10000,
        height: Math.round((stats.boxSum.height / stats.frames) * 10000) / 10000,
      },
    }))
    .sort((a, b) => (b.meanConfidence * b.frames) - (a.meanConfidence * a.frames));
  onProgress({ stage: 'DETECTING_SUBJECTS', progress: 90, message: 'Aggregated ' + subjects.length + ' detected subject(s).' });
  return {
    frames, subjects, model: runtime.info,
    sampleFps: Math.round(sampleFps * 100) / 100,
    inputWidth, inputHeight,
    warnings: [],
    detectedAt: new Date().toISOString(),
  };
}

// Pass 2: higher-rate detection + pose inside the candidate window, locked onto
// the operator-selected performer. If the tracker loses the subject, the crop
// holds the last known body position and a warning is recorded; it never
// silently switches to another person.
export async function trackPerformerInWindow({ sourcePath, start, end, sourceWidth, sourceHeight, subject, signal, onProgress = () => {}, options }) {
  if (!subject || typeof subject.id !== 'string' || !subject.meanBox) throw new Error('A detected subject with a reference box is required for automatic tracking');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('Clip window must have a positive duration');
  const opts = options ?? visionOptions();
  const runtime = opts.runtime ?? await getVisionRuntime(opts);
  onProgress({ stage: 'ANALYSING', progress: 10, message: 'Vision model runtime is ready; decoding the clip window.' });
  const duration = end - start;
  const fps = opts.trackFps;
  const inputWidth = opts.inputWidth;
  const inputHeight = evenFrameHeight(inputWidth, sourceWidth, sourceHeight);
  const layout = { start, duration, fps, width: inputWidth, height: inputHeight };
  const frameStream = opts.frameSource ? opts.frameSource({ fps, width: inputWidth, height: inputHeight, start, duration }) : decodeRgbFrames(sourcePath, layout, { signal });
  const detectFrame = opts.detectFrame ?? ((buffer) => detectVisionFrame(runtime, buffer, inputWidth, inputHeight));
  const tracker = new MultiPersonTracker(opts.maxMissedFrames === undefined ? {} : { maxMissedFrames: opts.maxMissedFrames });
  const seedBox = validateNormalizedBox(subject.meanBox, 'Selected subject reference box');
  const keyframes = [];
  const warnings = [];
  const reacquisitions = [];
  let lockedId = null;
  let holdCount = 0;
  let holdBox = null;
  let holdConfidence = 0;
  let holdVelX = 0;
  let holdVelY = 0;
  let lastLockedCenter = null;
  let lastLockedTime = null;
  let sawAmbiguity = false;
  let landmarkFrames = 0;
  let lostAnnounced = false;
  const expectedFrames = Math.max(1, Math.round(duration * fps));
  let index = 0;
  for await (const rawFrame of frameStream) {
    const time = Math.min(end, start + index / fps);
    const { persons, pose } = await detectFrame(rawFrame);
    const tracked = tracker.step(time, persons.map((person) => ({ box: person.box, confidence: person.confidence })));
    if (lockedId === null) {
      const nearest = tracked.filter((entry) => entry.state !== 'LOST')
        .map((entry) => ({ entry, distance: boxCenterDistance(entry.box, seedBox) }))
        .sort((a, b) => a.distance - b.distance)[0];
      if (nearest && nearest.distance <= 0.15) {
        lockedId = nearest.entry.id;
        onProgress({ stage: 'DETECTING_SUBJECTS', progress: 78, message: 'Locked onto the selected performer (subject ' + subject.id + ').' });
      } else if (index >= Math.max(2, expectedFrames * 0.5)) {
        throw new Error('The selected performer was not detected in the selected clip window. Run people detection again or choose a different subject.');
      }
    }
    const locked = (() => {
      const current = lockedId === null ? null : tracked.find((entry) => entry.id === lockedId && entry.state !== 'LOST');
      if (current || lockedId === null || !holdBox) return current;
      // The locked track id was dropped (occlusion exceeded the hold window).
      // Re-acquire the same performer by position/size continuity with the last
      // held body box; never jump to a person appearing elsewhere in the scene.
      const elapsed = holdCount / fps;
      const predictedX = Math.min(1, Math.max(0, holdBox.x + holdVelX * elapsed));
      const predictedY = Math.min(1, Math.max(0, holdBox.y + holdVelY * elapsed));
      const predicted = { x: predictedX, y: predictedY, width: holdBox.width, height: holdBox.height };
      const gate = Math.min(0.2, 0.1 + 0.02 * holdCount);
      const candidates = tracked
        .filter((entry) => entry.state !== 'LOST' && (entry.hits >= 2 || entry.confidence >= 0.55))
        .map((entry) => ({ entry, distance: boxCenterDistance(entry.box, predicted) }))
        .filter(({ entry, distance }) => distance <= gate
          && entry.box.width / holdBox.width < 2.2 && entry.box.width / holdBox.width > 0.45
          && entry.box.height / holdBox.height < 2.2 && entry.box.height / holdBox.height > 0.45)
        .sort((a, b) => a.distance - b.distance);
      if (!candidates.length) return null;
      const chosen = candidates[0];
      if (candidates.length > 1 && (candidates[1].distance - chosen.distance) < 0.05) {
        sawAmbiguity = true;
        warnings.push('Re-acquisition after occlusion at ' + (Math.round(time * 100) / 100) + 's was ambiguous; the nearest candidate was kept. Review the track before export.');
      }
      warnings.push('Re-acquired the selected performer at ' + (Math.round(time * 100) / 100) + 's after ' + (Math.round(elapsed * 100) / 100) + 's without detections; identity confirmed by position and size continuity.');
      reacquisitions.push({ time: Math.round(time * 1000) / 1000, afterSeconds: Math.round(elapsed * 100) / 100 });
      return chosen.entry;
    })();
    if (locked) {
      holdCount = 0;
      sawAmbiguity = sawAmbiguity || locked.ambiguous;
      const attached = attachPoseToBox(pose, locked.box, inputWidth, inputHeight);
      const envelope = attached ? bodyEnvelopeFromPose({ landmarks: attached.landmarks }, locked.box) : null;
      const box = envelope?.box ?? locked.box;
      const confidence = Math.min(locked.confidence, envelope ? 0.65 + 0.35 * envelope.coverage : 0.55) * (locked.ambiguous ? 0.8 : 1);
      const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      if (lastLockedCenter && lastLockedTime !== null && time > lastLockedTime) {
        const dtLocked = time - lastLockedTime;
        holdVelX = 0.6 * holdVelX + 0.4 * ((center.x - lastLockedCenter.x) / dtLocked);
        holdVelY = 0.6 * holdVelY + 0.4 * ((center.y - lastLockedCenter.y) / dtLocked);
      }
      lastLockedCenter = center;
      lastLockedTime = time;
      holdBox = box;
      holdConfidence = confidence;
      keyframes.push({
        time: Math.round(time * 1000) / 1000,
        x: Math.round(box.x * sourceWidth),
        y: Math.round(box.y * sourceHeight),
        width: Math.round(box.width * sourceWidth),
        height: Math.round(box.height * sourceHeight),
        confidence: Math.round(confidence * 1000) / 1000,
        visibility: envelope?.quality ?? 'BOX_ONLY',
        landmarks: envelope ? envelope.landmarks.map((point) => ({ name: point.name, x: Math.round(point.x * 10000) / 10000, y: Math.round(point.y * 10000) / 10000, score: Math.round(point.score * 1000) / 1000 })) : null,
      });
      if (envelope) landmarkFrames += 1;
    } else if (lockedId !== null) {
      holdCount += 1;
      if (holdBox) {
        const decayed = Math.max(0.05, holdConfidence * 0.9 ** holdCount);
        keyframes.push({
          time: Math.round(time * 1000) / 1000,
          x: Math.round(holdBox.x * sourceWidth),
          y: Math.round(holdBox.y * sourceHeight),
          width: Math.round(holdBox.width * sourceWidth),
          height: Math.round(holdBox.height * sourceHeight),
          confidence: Math.round(decayed * 1000) / 1000,
          visibility: 'OCCLUDED',
          landmarks: null,
        });
      }
      if (!lostAnnounced) {
        lostAnnounced = true;
        warnings.push('The tracker lost the selected performer around ' + (Math.round(time * 100) / 100) + 's and holds the last known body position instead of switching to another person.');
      }
    }
    index += 1;
    onProgress({ stage: 'ANALYSING', progress: 10 + Math.min(62, (index / expectedFrames) * 62), message: 'Tracked ' + index + ' sampled frame(s) for the selected performer.' });
  }
  if (lockedId === null) throw new Error('The selected performer was not detected in the selected clip window. Run people detection again or choose a different subject.');
  if (!keyframes.length) throw new Error('No usable tracking frames were produced for the selected performer');
  if (keyframes.length < 2) keyframes.push({ ...keyframes[0], time: Math.round(end * 1000) / 1000 });
  if (sawAmbiguity) warnings.push('Two or more people were close enough that identity was uncertain on some frames; review the track before export.');
  const meanConfidence = keyframes.reduce((sum, point) => sum + point.confidence, 0) / keyframes.length;
  onProgress({ stage: 'TRACKING', progress: 94, message: 'Built a ' + keyframes.length + '-keyframe body-follow path (' + landmarkFrames + ' pose-estimated frames).' });
  return {
    method: 'vision_pose_tracking',
    subjectId: subject.id,
    keyframes,
    meanConfidence: Math.round(meanConfidence * 1000) / 1000,
    warnings,
    reacquisitions,
    trackingSource: 'automatic_vision',
    model: runtime.info,
    trackFps: fps,
    landmarkFrames,
    generatedAt: new Date().toISOString(),
  };
}
