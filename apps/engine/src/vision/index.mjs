import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { associateDetections } from './association.mjs';
import { VisionInferenceWorker } from './inference-client.mjs';
import { MOVENET_MODEL, getModelDirectory } from './model-manifest.mjs';

const MAX_FRAMES = 240;
const MAX_DURATION_SECONDS = 180;

function scaledDimensions(width, height, maximum = 512) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2) throw new Error('Vision source dimensions are invalid');
  const ratio = Math.min(1, maximum / Math.max(width, height));
  return { width: Math.max(2, Math.floor(width * ratio / 2) * 2), height: Math.max(2, Math.floor(height * ratio / 2) * 2) };
}

async function* decodeRgbFrames(filePath, { start, duration, fps, width, height, signal }) {
  const filter = `fps=${fps},scale=${width}:${height}:flags=area,format=rgb24`;
  const args = ['-hide_banner', '-loglevel', 'error', '-ss', String(start), '-i', resolve(filePath), '-t', String(duration), '-map', '0:v:0', '-vf', filter, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'];
  const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal });
  let stderr = Buffer.alloc(0);
  child.stderr.on('data', (chunk) => { stderr = Buffer.concat([stderr, chunk]).subarray(-16 * 1024); });
  const closed = new Promise((resolveClose, rejectClose) => {
    child.once('error', rejectClose);
    child.once('close', (code, terminationSignal) => resolveClose({ code, terminationSignal }));
  });
  const frameBytes = width * height * 3;
  let carry = Buffer.alloc(0);
  try {
    for await (const chunk of child.stdout) {
      const combined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let offset = 0;
      while (combined.length - offset >= frameBytes) {
        yield Buffer.from(combined.subarray(offset, offset + frameBytes));
        offset += frameBytes;
      }
      carry = Buffer.from(combined.subarray(offset));
    }
    const result = await closed;
    if (result.code !== 0) throw new Error(`FFmpeg vision decode failed (${result.terminationSignal ?? result.code}): ${stderr.toString('utf8').trim() || 'unsupported or damaged media'}`);
    if (carry.length) throw new Error(`FFmpeg returned a truncated vision frame (${carry.length} of ${frameBytes} bytes)`);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  }
}

export async function detectVideoSubjects(filePath, { start = 0, end, sourceWidth, sourceHeight, sampleFps = 1, onProgress = () => {}, signal, modelDirectory = getModelDirectory() } = {}) {
  if (![start, end, sourceWidth, sourceHeight, sampleFps].every(Number.isFinite) || start < 0 || end <= start || sampleFps < 0.5 || sampleFps > 2) {
    throw new Error('Vision time range, dimensions, or sampling rate is invalid');
  }
  const duration = end - start;
  if (duration > MAX_DURATION_SECONDS || Math.ceil(duration * sampleFps) > MAX_FRAMES) throw new Error('Automatic detection is limited to 180 seconds or 240 sampled frames per request');
  const info = await stat(filePath);
  if (!info.isFile() || info.size <= 0) throw new Error('Vision source media is unavailable');
  const dimensions = scaledDimensions(sourceWidth, sourceHeight);
  const worker = new VisionInferenceWorker(modelDirectory);
  const frames = [];
  let index = 0;
  try {
    onProgress({ stage: 'DETECTING_SUBJECTS', progress: 3, message: 'Loading the verified local MoveNet model in an isolated CPU worker.' });
    await worker.ready;
    for await (const frame of decodeRgbFrames(filePath, { start, duration, fps: sampleFps, ...dimensions, signal })) {
      if (signal?.aborted) throw new Error('Automatic detection was cancelled');
      const detections = await worker.detect(frame, dimensions.width, dimensions.height);
      const timestamp = Math.min(end, start + index / sampleFps);
      frames.push({ time: timestamp, detections });
      index++;
      const progress = Math.min(92, Math.round(8 + index / Math.max(1, Math.ceil(duration * sampleFps)) * 82));
      onProgress({ stage: 'DETECTING_SUBJECTS', progress, message: `Detected ${detections.length} person pose(s) at ${timestamp.toFixed(2)}s.` });
    }
  } finally {
    await worker.close();
  }
  if (!frames.length) throw new Error('No video frames were decoded for human detection');
  const tracks = associateDetections(frames);
  const warnings = [];
  if (!tracks.length) warnings.push('MoveNet did not detect a person above its confidence threshold in the sampled frames.');
  if (tracks.some((track) => track.identityUncertain)) warnings.push('One or more short-term track associations were ambiguous. Review IDs before selecting a target; the model does not re-identify people.');
  onProgress({ stage: 'DETECTING_SUBJECTS', progress: 98, message: `Recorded ${tracks.length} short-term person track(s) from ${frames.length} sampled frame(s).` });
  return {
    modelId: MOVENET_MODEL.name,
    modelVersion: MOVENET_MODEL.version,
    modelLicense: MOVENET_MODEL.license,
    sampleFps,
    sampleCount: frames.length,
    coordinateSystem: 'normalized_to_source_frame',
    tracks,
    warnings,
    generatedAt: new Date().toISOString(),
  };
}

export { associateDetections } from './association.mjs';
export { makeHumanObservation, poseBodyEnvelope, validNormalizedBox } from './observations.mjs';
export { buildObservationCropPlan } from './framing.mjs';
export { MOVENET_MODEL, VISION_TEST_FIXTURE, getModelDirectory } from './model-manifest.mjs';
