import { createId } from './core.mjs';

// Music-video analysis profile. Music videos differ fundamentally from spoken
// content: selection is driven by artist visibility, performance intensity and
// visually distinctive moments, not dialogue density. Every scored feature here
// is measured from decoded frames, tracked people and audio RMS — no semantic
// classification is claimed.

export const MUSIC_VIDEO_DURATIONS = Object.freeze([15, 30, 45, 60]);

export const MUSIC_VIDEO_WEIGHTS = Object.freeze({
  artistVisibility: 0.24,
  performanceIntensity: 0.2,
  closeUp: 0.12,
  movement: 0.14,
  audioEnergy: 0.14,
  sceneQuality: 0.08,
  continuity: 0.08,
});

const ROUND = (value, places = 3) => {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
};

function mean(values) {
  const finite = values.filter(Number.isFinite);
  return finite.length ? finite.reduce((sum, value) => sum + value, 0) / finite.length : 0;
}

function clamp01(value) { return Math.max(0, Math.min(1, value)); }

export function resolvePrimarySubjectId({ vision, primarySubjectId } = {}) {
  if (!vision || !Array.isArray(vision.subjects) || vision.subjects.length === 0) return null;
  if (primarySubjectId) {
    const explicit = vision.subjects.find((subject) => subject.id === primarySubjectId);
    if (explicit) return explicit.id;
  }
  // Default: the subject with the greatest overall presence, so automatic runs
  // still centre on the dominant performer. The operator can override this.
  const ranked = [...vision.subjects].sort((a, b) => (b.frames * b.meanConfidence) - (a.frames * a.meanConfidence));
  return ranked[0]?.id ?? null;
}

// Builds one feature row per analysis signal second, combining the audio/visual
// signal rows with the vision tracking frames for the primary subject.
export function buildMusicVideoFeatures({ signals, vision, primarySubjectId, sourceWidth, sourceHeight }) {
  const framesBySecond = new Map();
  if (vision?.frames) {
    for (const frame of vision.frames) {
      const second = Math.floor(frame.time);
      if (!framesBySecond.has(second)) framesBySecond.set(second, []);
      framesBySecond.get(second).push(frame);
    }
  }
  return signals.map((row) => {
    const second = Math.floor(row.time);
    const frames = framesBySecond.get(second) ?? [];
    let primary = null;
    let anyPersonArea = 0;
    let personCount = 0;
    let artistCenterOffset = 0.5;
    for (const frame of frames) {
      for (const person of frame.people ?? []) {
        personCount += 1;
        const area = (person.box?.width ?? 0) * (person.box?.height ?? 0);
        anyPersonArea = Math.max(anyPersonArea, area);
        if (primarySubjectId && person.subjectId === primarySubjectId && !primary) {
          primary = person;
          const centerX = (person.box?.x ?? 0) + (person.box?.width ?? 0) / 2;
          artistCenterOffset = Math.abs(centerX - 0.5);
        }
      }
    }
    const artistVisible = Boolean(primary);
    const artistArea = artistVisible ? (primary.box?.width ?? 0) * (primary.box?.height ?? 0) : 0;
    // A tracked body occupying a large share of the frame reads as a close-up.
    const closeUp = clamp01(anyPersonArea / 0.28);
    const performanceIntensity = clamp01(0.55 * clamp01(row.motion / 0.18) + 0.45 * row.audio);
    return {
      time: row.time,
      motion: clamp01(row.motion / 0.18),
      audio: clamp01(row.audio),
      sceneChange: Boolean(row.sceneChange),
      artistVisible,
      artistConfidence: artistVisible ? clamp01(primary.confidence ?? primary.trackingConfidence ?? 0.5) : 0,
      artistArea,
      artistCenterOffset,
      anyPerson: personCount > 0,
      closeUp,
      performanceIntensity,
      movement: clamp01(row.motion / 0.14),
      ensemble: !artistVisible && personCount > 0,
      sourceWidth: sourceWidth ?? null,
      sourceHeight: sourceHeight ?? null,
    };
  });
}

function sceneDescription(features) {
  const artistSeconds = features.filter((row) => row.artistVisible).length;
  const closeUpSeconds = features.filter((row) => row.closeUp > 0.5).length;
  const transitions = features.filter((row) => row.sceneChange).length;
  const meanAudio = mean(features.map((row) => row.audio));
  const meanMotion = mean(features.map((row) => row.movement));
  const parts = [];
  if (artistSeconds > features.length * 0.6) parts.push('the primary artist stays on screen through most of the window');
  else if (artistSeconds > 0) parts.push('the primary artist appears intermittently');
  else if (features.some((row) => row.anyPerson)) parts.push('performers other than the selected artist appear');
  else parts.push('no tracked people appear in this window');
  if (closeUpSeconds > features.length * 0.5) parts.push('framing is dominated by close-ups');
  if (transitions >= 3) parts.push(`${transitions} distinct shot changes`);
  else if (transitions === 0) parts.push('a single continuous shot');
  if (meanAudio > 0.6 && meanMotion > 0.5) parts.push('high-energy performance with strong movement');
  else if (meanAudio > 0.6) parts.push('high audio energy');
  else if (meanMotion > 0.5) parts.push('sustained visual movement');
  return parts.join('; ');
}

function reasonsFor(features, breakdown, primary) {
  const reasons = [];
  if (breakdown.artistVisibility > 0.5) reasons.push(`Primary artist is visible in most sampled frames${primary ? ` (${primary})` : ''}.`);
  if (breakdown.performanceIntensity > 0.45) reasons.push('Sustained performance intensity across measured motion and audio energy.');
  if (breakdown.closeUp > 0.4) reasons.push('Large, well-framed subject presence suited to vertical cropping.');
  if (breakdown.audioEnergy > 0.55) reasons.push('The loudest audio section of the video falls inside this window.');
  if (breakdown.movement > 0.5) reasons.push('Distinctive, sustained movement in the sampled frames.');
  if (breakdown.sceneQuality > 0.6) reasons.push('Comparatively stable framing for a clean short-form crop.');
  if (!reasons.length) reasons.push('Baseline continuity of the measured signals; no single signal dominates.');
  return reasons;
}

function suggestedAspects(features, artistArea) {
  const meanArea = mean(features.map((row) => row.artistArea || row.closeUp * 0.28));
  const meanOffset = mean(features.map((row) => row.artistCenterOffset));
  const ratios = [];
  // A tall, centred subject crops cleanly to 9:16; wide ensembles start at 16:9.
  if (meanArea > 0.12 || meanOffset < 0.18) ratios.push('9:16');
  else if (meanOffset < 0.32) { ratios.push('9:16', '1:1'); }
  else { ratios.push('1:1', '16:9', '9:16'); }
  if (artistArea && meanArea < 0.06) { ratios.push('16:9'); }
  return [...new Set(ratios)].slice(0, 3);
}

export function generateMusicVideoCandidates({
  sourceId, duration, profile = 'music_video', signals, vision = null, primarySubjectId = null,
  targetSeconds = 30, limit = 8, maxSeconds = null,
}) {
  if (!MUSIC_VIDEO_DURATIONS.includes(targetSeconds)) {
    throw new Error(`Unsupported music-video clip duration: ${targetSeconds}. Choose one of ${MUSIC_VIDEO_DURATIONS.join(', ')} seconds.`);
  }
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Duration must be positive');
  const rows = [...(signals ?? [])].sort((a, b) => a.time - b.time);
  if (!rows.length) return [];
  const effectivePrimary = resolvePrimarySubjectId({ vision, primarySubjectId });
  const features = buildMusicVideoFeatures({ signals: rows, vision, primarySubjectId: effectivePrimary, sourceWidth: vision?.sourceWidth, sourceHeight: vision?.sourceHeight });
  const windowSize = Math.min(targetSeconds, duration);
  const windowSeconds = Math.max(1, Math.round(windowSize));
  const maxDuration = maxSeconds ?? Math.min(windowSize * 1.5, duration);

  // Candidate starts are snapped to measured scene changes so clips begin on
  // real shot boundaries instead of arbitrary seconds.
  const sceneTimes = features.filter((row) => row.sceneChange).map((row) => row.time);
  const rawStarts = [];
  const stride = Math.max(1, Math.floor(windowSize / 4));
  for (let start = 0; start + windowSize <= duration + 0.001; start += stride) rawStarts.push(start);
  if (duration - windowSize > 0 && !rawStarts.includes(Math.max(0, duration - windowSize))) rawStarts.push(duration - windowSize);
  const starts = rawStarts.map((start) => {
    if (!sceneTimes.length) return start;
    let best = start;
    let bestDistance = 1.5;
    for (const sceneTime of sceneTimes) {
      const distance = Math.abs(sceneTime - start);
      if (distance < bestDistance) { bestDistance = distance; best = sceneTime; }
    }
    return Math.max(0, Math.min(duration - windowSize, best));
  });

  const audioMax = Math.max(0.01, ...features.map((row) => row.audio));
  const seen = [];
  const candidates = starts.map((start) => {
    const end = Math.min(duration, start + windowSize);
    const inside = features.filter((row) => row.time >= start && row.time < end);
    if (inside.length < 2) return null;
    const artistCoverage = inside.filter((row) => row.artistVisible).length / inside.length;
    const breakdown = {
      artistVisibility: ROUND(artistCoverage * MUSIC_VIDEO_WEIGHTS.artistVisibility),
      performanceIntensity: ROUND(mean(inside.map((row) => row.performanceIntensity)) * MUSIC_VIDEO_WEIGHTS.performanceIntensity),
      closeUp: ROUND(mean(inside.map((row) => row.closeUp)) * MUSIC_VIDEO_WEIGHTS.closeUp),
      movement: ROUND(mean(inside.map((row) => row.movement)) * MUSIC_VIDEO_WEIGHTS.movement),
      audioEnergy: ROUND((mean(inside.map((row) => row.audio)) / audioMax) * MUSIC_VIDEO_WEIGHTS.audioEnergy),
      sceneQuality: ROUND(clamp01(1 - inside.filter((row) => row.sceneChange).length / Math.max(1, windowSeconds / 4)) * MUSIC_VIDEO_WEIGHTS.sceneQuality),
      continuity: ROUND((inside.length / Math.max(1, end - start)) * MUSIC_VIDEO_WEIGHTS.continuity),
    };
    // Ensemble windows without the primary artist must earn their place on
    // measurable performance value, not just coverage.
    const ensemblePenalty = artistCoverage === 0 && inside.some((row) => row.anyPerson) ? 0.1 : 0;
    const noPersonPenalty = artistCoverage === 0 && !inside.some((row) => row.anyPerson) ? 0.18 : 0;
    const score = ROUND(Math.max(0, Math.min(1, Object.values(breakdown).reduce((sum, value) => sum + value, 0) - ensemblePenalty - noPersonPenalty)));
    const confidenceValues = inside.filter((row) => row.artistVisible).map((row) => row.artistConfidence);
    const trackingConfidence = confidenceValues.length ? ROUND(mean(confidenceValues)) : null;
    const cropConfidence = ROUND(clamp01(
      0.45 * artistCoverage
      + 0.3 * mean(inside.map((row) => row.artistVisible ? 1 - row.artistCenterOffset : 0.35))
      + 0.25 * clamp01(1 - inside.filter((row) => row.sceneChange).length / Math.max(1, windowSeconds / 6)),
    ));
    const warnings = [];
    if (artistCoverage === 0 && inside.some((row) => row.anyPerson)) warnings.push('The primary artist was not detected in this window; other performers dominate it.');
    if (artistCoverage === 0 && !inside.some((row) => row.anyPerson)) warnings.push('No tracked people appear in this window; scored on audio and visual signals only.');
    if (trackingConfidence !== null && trackingConfidence < 0.45) warnings.push('Primary-artist detection confidence is low across this window; confirm the identity before export.');
    if (inside.filter((row) => row.sceneChange).length > windowSeconds / 2) warnings.push('Very frequent shot changes may make a single crop path jump between subjects.');
    return {
      id: createId(), sourceId, start: ROUND(start, 2), end: ROUND(end, 2), duration: ROUND(end - start, 2),
      profile, score, scoreBreakdown: breakdown,
      signals: reasonsFor(inside, breakdown, effectivePrimary),
      sceneDescription: sceneDescription(inside),
      reasonForSelection: reasonsFor(inside, breakdown, effectivePrimary).join(' '),
      primaryCharacterIdentity: effectivePrimary ?? 'UNIDENTIFIED',
      characterTrackingConfidence: trackingConfidence,
      clipQualityScore: score,
      cropConfidence,
      suggestedAspectRatios: suggestedAspects(inside, mean(inside.map((row) => row.artistArea))),
      cropWarnings: warnings,
      warnings,
      detectionSignals: {
        artistCoverage: ROUND(artistCoverage),
        meanAudioEnergy: ROUND(mean(inside.map((row) => row.audio))),
        meanMovement: ROUND(mean(inside.map((row) => row.movement))),
        closeUpRatio: ROUND(inside.filter((row) => row.closeUp > 0.5).length / inside.length),
        sceneChanges: inside.filter((row) => row.sceneChange).length,
      },
      analysisStatus: 'COMPLETE', reviewStatus: 'PENDING', rightsStatus: 'UNKNOWN', notes: '',
    };
  }).filter(Boolean).sort((a, b) => b.score - a.score || a.start - b.start);

  const selected = [];
  for (const candidate of candidates) {
    if (candidate.duration > maxDuration + 0.001) continue;
    const duplicated = selected.some((item) => {
      const overlap = Math.min(candidate.end, item.end) - Math.max(candidate.start, item.start);
      if (overlap <= Math.min(candidate.duration, item.duration) * 0.35) return false;
      const nearIdentical = Math.abs(candidate.start - item.start) < 1
        && Math.abs(candidate.detectionSignals.meanAudioEnergy - item.detectionSignals.meanAudioEnergy) < 0.05
        && Math.abs(candidate.detectionSignals.meanMovement - item.detectionSignals.meanMovement) < 0.05;
      // Windows sharing more than half of the shorter clip repeat the same
      // moment substantially; keep the higher-scored one instead.
      return nearIdentical || overlap > Math.min(candidate.duration, item.duration) * 0.5;
    });
    if (duplicated) continue;
    selected.push(candidate);
    if (selected.length >= limit) break;
  }
  return selected.sort((a, b) => a.start - b.start);
}
