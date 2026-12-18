import { randomUUID } from 'node:crypto';

export const PROFILES = Object.freeze({
  wildlife: { label: 'Wildlife documentary', weights: { motion: 0.34, audio: 0.08, scenes: 0.25, stability: 0.16, continuity: 0.17 } },
  comedy: { label: 'Sitcom & comedy', weights: { motion: 0.13, audio: 0.32, scenes: 0.21, stability: 0.12, continuity: 0.22 } },
  animation: { label: 'Cartoons & animation', weights: { motion: 0.31, audio: 0.17, scenes: 0.24, stability: 0.12, continuity: 0.16 } },
  action: { label: 'Action & blockbusters', weights: { motion: 0.29, audio: 0.22, scenes: 0.24, stability: 0.13, continuity: 0.12 } },
  anime: { label: 'Anime', weights: { motion: 0.30, audio: 0.18, scenes: 0.24, stability: 0.12, continuity: 0.16 } },
  boxing: { label: 'Boxing & combat sports', weights: { motion: 0.39, audio: 0.14, scenes: 0.13, stability: 0.18, continuity: 0.16 } },
  biography: { label: 'Biography & docuseries', weights: { motion: 0.10, audio: 0.34, scenes: 0.16, stability: 0.20, continuity: 0.20 } },
  horror_tv: { label: 'Horror television', weights: { motion: 0.18, audio: 0.29, scenes: 0.25, stability: 0.13, continuity: 0.15 } },
  horror_film: { label: 'Horror films', weights: { motion: 0.20, audio: 0.28, scenes: 0.24, stability: 0.12, continuity: 0.16 } },
  football: { label: 'Football & sports', weights: { motion: 0.40, audio: 0.14, scenes: 0.18, stability: 0.12, continuity: 0.16 } },
  music_video: { label: 'Music videos (artist-focused clips)', weights: { artistVisibility: 0.24, performanceIntensity: 0.2, closeUp: 0.12, movement: 0.14, audioEnergy: 0.14, sceneQuality: 0.08, continuity: 0.08 } },
});

export const JOB_STATES = Object.freeze([
  'INGESTED', 'PROBING', 'PREPARING', 'ANALYSING', 'DETECTING_SUBJECTS', 'TRACKING',
  'GENERATING_CANDIDATES', 'READY_FOR_REVIEW', 'APPROVED', 'REJECTED', 'RENDER_QUEUED',
  'RENDERING', 'VALIDATING', 'EXPORTED', 'FAILED', 'CANCELLED',
  'AUDIO_QUEUED', 'ANALYSING_LOUDNESS', 'MASTERING', 'AUDIO_VALIDATING',
  'PACKAGING', 'ARCHIVED', 'SOURCE_READY',
]);

const transitions = {
  INGESTED: ['PROBING', 'PACKAGING', 'CANCELLED', 'FAILED'], PROBING: ['PREPARING', 'SOURCE_READY', 'FAILED', 'CANCELLED'],
  PREPARING: ['ANALYSING', 'SOURCE_READY', 'FAILED', 'CANCELLED'], ANALYSING: ['DETECTING_SUBJECTS', 'GENERATING_CANDIDATES', 'FAILED', 'CANCELLED'],
  DETECTING_SUBJECTS: ['TRACKING', 'GENERATING_CANDIDATES', 'READY_FOR_REVIEW', 'FAILED', 'CANCELLED'],
  TRACKING: ['GENERATING_CANDIDATES', 'READY_FOR_REVIEW', 'FAILED', 'CANCELLED'],
  GENERATING_CANDIDATES: ['READY_FOR_REVIEW', 'FAILED', 'CANCELLED'],
  READY_FOR_REVIEW: ['APPROVED', 'REJECTED', 'RENDER_QUEUED', 'CANCELLED'],
  APPROVED: ['RENDER_QUEUED', 'REJECTED'], REJECTED: ['READY_FOR_REVIEW'],
  RENDER_QUEUED: ['RENDERING', 'CANCELLED', 'FAILED'], RENDERING: ['VALIDATING', 'CANCELLED', 'FAILED'],
  VALIDATING: ['EXPORTED', 'FAILED'], EXPORTED: [], FAILED: ['RENDER_QUEUED', 'AUDIO_QUEUED'], CANCELLED: [],
  AUDIO_QUEUED: ['ANALYSING_LOUDNESS', 'MASTERING', 'AUDIO_VALIDATING', 'FAILED', 'CANCELLED'],
  ANALYSING_LOUDNESS: ['MASTERING', 'FAILED', 'CANCELLED'],
  MASTERING: ['AUDIO_VALIDATING', 'FAILED', 'CANCELLED'],
  AUDIO_VALIDATING: ['EXPORTED', 'FAILED'],
  PACKAGING: ['ARCHIVED', 'FAILED', 'CANCELLED'], ARCHIVED: [],
};

export function canTransition(from, to) {
  return JOB_STATES.includes(to) && (transitions[from] ?? []).includes(to);
}

export function normalizeAspect(aspect) {
  const supported = { '9:16': 9 / 16, '1:1': 1, '16:9': 16 / 9 };
  if (!(aspect in supported)) throw new Error(`Unsupported aspect ratio: ${aspect}`);
  return { label: aspect, ratio: supported[aspect] };
}

export function validateMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') throw new Error('Media metadata is missing');
  if (!Number.isFinite(metadata.duration) || metadata.duration <= 0) throw new Error('Media duration must be positive');
  if (!Number.isInteger(metadata.width) || metadata.width <= 0 || !Number.isInteger(metadata.height) || metadata.height <= 0) {
    throw new Error('A valid video stream with width and height is required');
  }
  if (!metadata.videoCodec) throw new Error('The video codec could not be identified');
  return metadata;
}

function mean(values, selector = (item) => item.value) {
  const selected = values.map(selector).filter(Number.isFinite);
  return selected.length ? selected.reduce((sum, value) => sum + value, 0) / selected.length : 0;
}

function rounded(value, places = 3) {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

export function generateCandidates({ sourceId, duration, profile = 'biography', signals, minSeconds = 8, preferredSeconds = 20, maxSeconds = 45, limit = 8 }) {
  const profileInfo = PROFILES[profile];
  if (!profileInfo) throw new Error(`Unknown analysis profile: ${profile}`);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Duration must be positive');
  const rows = [...(signals ?? [])].sort((a, b) => a.time - b.time);
  if (!rows.length) return [];

  const windowSize = Math.max(1, Math.min(maxSeconds, Math.max(minSeconds, Math.min(preferredSeconds, duration))));
  const stride = Math.max(1, Math.floor(Math.min(windowSize / 2, 5)));
  const starts = [];
  for (let start = 0; start + windowSize <= duration; start += stride) starts.push(start);
  if (!starts.length) starts.push(0);
  else if (duration - windowSize - starts.at(-1) > stride / 2) starts.push(duration - windowSize);

  const motionMax = Math.max(1, ...rows.map((row) => row.motion ?? 0));
  const audioMax = Math.max(1, ...rows.map((row) => row.audio ?? 0));
  const candidates = starts.map((start) => {
    const end = Math.min(duration, start + windowSize);
    const inside = rows.filter((row) => row.time >= start && row.time < end);
    const motion = Math.min(1, mean(inside, (r) => r.motion) / motionMax);
    const audio = Math.min(1, mean(inside, (r) => r.audio) / audioMax);
    const scenes = Math.min(1, inside.filter((r) => r.sceneChange).length / Math.max(1, windowSize / 8));
    const stability = Math.max(0, Math.min(1, 1 - mean(inside, (r) => r.motion) / (motionMax * 1.35)));
    const continuity = Math.min(1, (inside.length / Math.max(1, end - start)) * 0.8 + (inside.length ? 0.2 : 0));
    const breakdown = {
      subjectActivity: rounded(motion * profileInfo.weights.motion),
      audioActivity: rounded(audio * profileInfo.weights.audio),
      sceneTransitions: rounded(scenes * profileInfo.weights.scenes),
      visualStability: rounded(stability * profileInfo.weights.stability),
      temporalCoverage: rounded(continuity * profileInfo.weights.continuity),
    };
    const score = rounded(Math.min(1, Object.values(breakdown).reduce((sum, value) => sum + value, 0)));
    const activeSignals = [];
    if (motion > 0.4) activeSignals.push('elevated visual motion in sampled frames');
    if (audio > 0.4) activeSignals.push('elevated audio energy');
    if (scenes > 0) activeSignals.push('one or more detected visual transitions');
    if (stability > 0.55) activeSignals.push('comparatively stable visual sequence');
    return {
      id: randomUUID(), sourceId, start: rounded(start, 2), end: rounded(end, 2), duration: rounded(end - start, 2),
      profile, score: rounded(score), scoreBreakdown: breakdown, signals: activeSignals,
      detectionSignals: { meanVisualMotion: rounded(motion), meanAudioEnergy: rounded(audio), sceneChangeDensity: rounded(scenes), visualStability: rounded(stability) },
      trackingConfidence: null, suggestedAspectRatios: ['9:16', '1:1', '16:9'], cropWarnings: [],
      analysisStatus: 'COMPLETE', reviewStatus: 'PENDING', rightsStatus: 'UNKNOWN', notes: '',
    };
  }).sort((a, b) => b.score - a.score || a.start - b.start);

  const selected = [];
  for (const candidate of candidates) {
    if (selected.every((item) => candidate.end <= item.start || candidate.start >= item.end)) selected.push(candidate);
    if (selected.length >= limit) break;
  }
  return selected.sort((a, b) => a.start - b.start);
}

function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }

// Character-locked crop planning: the crop window follows the tracked subject box
// with bounded velocity anticipation, full-body headroom bias, and a measurable
// subject-safe-area evaluation for every keyframe.
export function generateCropPlan(track, { sourceWidth, sourceHeight, aspect = '9:16', margin = 1.35, smoothing = 0.28, mode = 'single_subject_follow', anticipationSeconds = 0.3, headroomRatio = 0.12 }) {
  const { ratio } = normalizeAspect(aspect);
  if (!Number.isInteger(sourceWidth) || !Number.isInteger(sourceHeight) || sourceWidth < 2 || sourceHeight < 2) throw new Error('Invalid source dimensions');
  if (!Array.isArray(track) || track.length === 0) throw new Error('Subject tracking has no keyframes');
  const points = [...track].sort((a, b) => a.time - b.time);
  const valid = points.filter((p) => [p.x, p.y, p.width, p.height].every(Number.isFinite) && p.width > 0 && p.height > 0);
  if (!valid.length) throw new Error('Tracking keyframes contain no valid bounding boxes');
  const maxBoxWidth = Math.max(...valid.map((p) => p.width));
  const maxBoxHeight = Math.max(...valid.map((p) => p.height));
  const [ratioWidth, ratioHeight] = aspect.split(':').map(Number);
  const maximumScale = Math.floor(Math.min(sourceWidth / ratioWidth, sourceHeight / ratioHeight));
  if (maximumScale < 1) throw new Error('Source resolution is too small for the requested aspect ratio');
  const requiredScale = Math.ceil(Math.max(maxBoxWidth / ratioWidth, maxBoxHeight / ratioHeight) * margin);
  const scale = Math.max(1, Math.min(maximumScale, requiredScale));
  const cropWidth = ratioWidth * scale;
  const cropHeight = ratioHeight * scale;
  const warnings = new Set();
  if (maxBoxWidth > cropWidth || maxBoxHeight > cropHeight) warnings.add('Selected subject may be cropped because its tracked bounds exceed the available crop.');
  if (cropWidth < 320 || cropHeight < 320) warnings.add('The selected crop may not contain enough pixels for a high-resolution export.');
  if (valid.some((p) => (p.confidence ?? 1) < 0.35)) warnings.add('Tracking confidence is low for one or more keyframes. Review the target path.');

  // Per-keyframe velocity estimate (source px/s) used to anticipate movement so the
  // crop window leads the subject instead of trailing it.
  const velocity = valid.map((point, index) => {
    if (index < valid.length - 1) {
      const next = valid[index + 1];
      const dt = Math.max(0.04, next.time - point.time);
      return {
        vx: ((next.x + next.width / 2) - (point.x + point.width / 2)) / dt,
        vy: ((next.y + next.height / 2) - (point.y + point.height / 2)) / dt,
      };
    }
    if (index > 0) {
      const prev = valid[index - 1];
      const dt = Math.max(0.04, point.time - prev.time);
      return {
        vx: ((point.x + point.width / 2) - (prev.x + prev.width / 2)) / dt,
        vy: ((point.y + point.height / 2) - (prev.y + prev.height / 2)) / dt,
      };
    }
    return { vx: 0, vy: 0 };
  });
  const maxLeadX = cropWidth * 0.15;
  const maxLeadY = cropHeight * 0.15;

  let previous = null;
  const unsafeIntervals = [];
  const keyframes = valid.map((point, index) => {    const { vx, vy } = velocity[index];
    const leadX = clamp(vx * anticipationSeconds, -maxLeadX, maxLeadX) * ((point.confidence ?? 1) >= 0.35 ? 1 : 0.4);
    const leadY = clamp(vy * anticipationSeconds, -maxLeadY, maxLeadY) * ((point.confidence ?? 1) >= 0.35 ? 1 : 0.4);
    const centerX = point.x + point.width / 2 + leadX;
    let centerY = point.y + point.height / 2 + leadY;
    let y = clamp(centerY - cropHeight / 2, 0, sourceHeight - cropHeight);
    if (mode === 'full_body_fit' && point.height < cropHeight) {
      // Bias the crop upward so the subject's head keeps proportional headroom
      // while as much of the body as the crop height allows stays in frame.
      const headroom = Math.min(cropHeight * headroomRatio, (cropHeight - point.height) / 2);
      y = clamp(point.y - headroom, 0, sourceHeight - cropHeight);
    }
    let x = clamp(centerX - cropWidth / 2, 0, sourceWidth - cropWidth);
    if (previous) {
      const elapsed = Math.max(0.04, point.time - previous.time);
      const alpha = 1 - (1 - smoothing) ** (elapsed * 2);
      const maxStepX = sourceWidth * 0.12 * elapsed;
      const maxStepY = sourceHeight * 0.12 * elapsed;
      x = previous.x + clamp((x - previous.x) * alpha, -maxStepX, maxStepX);
      y = previous.y + clamp((y - previous.y) * alpha, -maxStepY, maxStepY);
    }
    // Containment restore: smoothing lag must never let the tracked body clip the
    // crop's safe area. Shift the window by the minimum amount that keeps the
    // subject inside the inset safe region (bounded by the source frame), even if
    // that exceeds the smoothing rate.
    const insetX = cropWidth * 0.02;
    const insetY = cropHeight * 0.02;
    const overflowRight = (point.x + point.width + insetX) - (x + cropWidth);
    const overflowLeft = (x + insetX) - point.x;
    const restoreX = Math.max(0, overflowRight, overflowLeft);
    if (restoreX > 0) x = clamp(x + (overflowRight >= overflowLeft ? restoreX : -restoreX), 0, sourceWidth - cropWidth);
    const overflowBottom = (point.y + point.height + insetY) - (y + cropHeight);
    const overflowTop = (y + insetY) - point.y;
    const restoreY = Math.max(0, overflowBottom, overflowTop);
    if (restoreY > 0) y = clamp(y + (overflowBottom >= overflowTop ? restoreY : -restoreY), 0, sourceHeight - cropHeight);
    // Subject-safe-area evaluation: the tracked body box must sit fully inside the
    // crop rect (2% inset) for the framing to count as safe at this keyframe.
    const subjectInSafeArea = point.x >= x + insetX && point.y >= y + insetY
      && point.x + point.width <= x + cropWidth - insetX
      && point.y + point.height <= y + cropHeight - insetY;
    const keyframe = {
      time: rounded(point.time, 3), x: rounded(x, 2), y: rounded(y, 2), width: cropWidth, height: cropHeight,
      confidence: rounded(point.confidence ?? 1), subjectInSafeArea,
    };
    if (!subjectInSafeArea) {
      unsafeIntervals.push(point.time);
    }
    previous = keyframe;
    return keyframe;
  });
  if (unsafeIntervals.length) {
    warnings.add('The subject leaves the safe area of the crop at ' + unsafeIntervals.length + ' tracked keyframe(s) between ' + rounded(unsafeIntervals[0], 1) + 's and ' + rounded(unsafeIntervals[unsafeIntervals.length - 1], 1) + 's; the source frame limits how far the crop can follow. Review the affected interval.');
  }
  if (mode === 'full_body_fit' && warnings.has('Selected subject may be cropped because its tracked bounds exceed the available crop.')) {
    warnings.add('Full-body framing is not possible in this source composition; try a wider aspect ratio or manual framing.');
  }
  return { mode, aspect, sourceWidth, sourceHeight, cropWidth, cropHeight, keyframes, warnings: [...warnings], generatedAt: new Date().toISOString() };
}

export function matchTemplate(frame, frameWidth, frameHeight, template, templateWidth, templateHeight, previous, searchRadius = 32) {
  if (frame.length !== frameWidth * frameHeight || template.length !== templateWidth * templateHeight) throw new Error('Frame or template dimensions do not match grayscale pixels');
  if (templateWidth < 2 || templateHeight < 2 || templateWidth >= frameWidth || templateHeight >= frameHeight) throw new Error('Template must fit inside the search frame');
  const step = Math.max(1, Math.floor(Math.min(templateWidth, templateHeight) / 8));
  const centerX = previous ? previous.x + templateWidth / 2 : frameWidth / 2;
  const centerY = previous ? previous.y + templateHeight / 2 : frameHeight / 2;
  const minX = Math.max(0, Math.floor(centerX - searchRadius - templateWidth / 2));
  const maxX = Math.min(frameWidth - templateWidth, Math.ceil(centerX + searchRadius - templateWidth / 2));
  const minY = Math.max(0, Math.floor(centerY - searchRadius - templateHeight / 2));
  const maxY = Math.min(frameHeight - templateHeight, Math.ceil(centerY + searchRadius - templateHeight / 2));
  let best = { x: 0, y: 0, error: Infinity };
  for (let y = minY; y <= maxY; y += step) {
    for (let x = minX; x <= maxX; x += step) {
      let error = 0;
      let count = 0;
      for (let ty = 0; ty < templateHeight; ty += step) {
        for (let tx = 0; tx < templateWidth; tx += step) {
          error += Math.abs(frame[(y + ty) * frameWidth + x + tx] - template[ty * templateWidth + tx]);
          count++;
        }
      }
      error /= count * 255;
      if (error < best.error) best = { x, y, error };
    }
  }
  return { ...best, confidence: clamp(1 - best.error, 0, 1) };
}

export function createId() { return randomUUID(); }
