import { spawn } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { generateCropPlan, matchTemplate, validateMetadata } from './core.mjs';

const VIDEO_SAMPLE_WIDTH = 160;
const VIDEO_SAMPLE_HEIGHT = 90;
const TRACK_WIDTH = 320;
const TRACK_HEIGHT = 180;
const MAX_STDOUT = 16 * 1024 * 1024;

function tail(current, next, max = 64 * 1024) {
  const combined = Buffer.concat([current, next]);
  return combined.length > max ? combined.subarray(combined.length - max) : combined;
}

export function runProcess(command, args, { timeoutMs = 10 * 60_000, signal, maxOutput = MAX_STDOUT, cwd, onProgress, durationSeconds } = {}) {
  return new Promise((resolvePromise, reject) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal, cwd });
    } catch (error) {
      reject(new Error(`Unable to start ${command}: ${error.message}`));
      return;
    }
    const out = [];
    let outBytes = 0;
    let stderr = Buffer.alloc(0);
    let progressRemainder = '';
    let progressFields = {};
    let settled = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > maxOutput) {
        child.kill('SIGKILL');
        return;
      }
      if (onProgress) {
        const lines = `${progressRemainder}${chunk.toString('utf8')}`.split(/\r?\n/);
        progressRemainder = lines.pop() ?? '';
        for (const line of lines) {
          const separator = line.indexOf('=');
          if (separator < 1) continue;
          progressFields[line.slice(0, separator)] = line.slice(separator + 1);
          if (line.startsWith('progress=') && durationSeconds > 0) {
            const timestamp = progressFields.out_time_us ?? progressFields.out_time_ms;
            const seconds = Number(timestamp) / 1_000_000;
            if (Number.isFinite(seconds)) onProgress({ progress: Math.max(0, Math.min(100, seconds / durationSeconds * 100)), seconds });
          }
        }
      } else out.push(chunk);
    });
    child.stderr.on('data', (chunk) => { stderr = tail(stderr, chunk); });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${command} could not run: ${error.message}`));
    });
    child.once('close', (code, terminationSignal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const diagnostic = stderr.toString('utf8').trim();
      if (code !== 0) {
        const reason = outBytes > maxOutput ? 'command output exceeded the safety limit' : diagnostic || `exit code ${code}`;
        reject(new Error(`${command} failed (${terminationSignal ?? code}): ${reason}`));
        return;
      }
      resolvePromise({ stdout: Buffer.concat(out), stderr: diagnostic });
    });
  });
}

function parseFrameRate(rate) {
  if (!rate || rate === '0/0') return null;
  const [numerator, denominator] = rate.split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return numerator / denominator;
}

export async function probeMedia(filePath) {
  const { stdout } = await runProcess('ffprobe', [
    '-v', 'error', '-show_format', '-show_streams', '-of', 'json', resolve(filePath),
  ], { timeoutMs: 30_000, maxOutput: 8 * 1024 * 1024 });
  let payload;
  try { payload = JSON.parse(stdout.toString('utf8')); }
  catch { throw new Error('FFprobe returned invalid metadata'); }
  const video = payload.streams?.find((stream) => stream.codec_type === 'video');
  if (!video) throw new Error('No video stream was found in the selected media');
  const audio = payload.streams?.find((stream) => stream.codec_type === 'audio');
  const format = payload.format ?? {};
  const duration = Number(video.duration ?? format.duration);
  const metadata = {
    duration,
    width: Number(video.width),
    height: Number(video.height),
    videoCodec: video.codec_name ?? null,
    audioCodec: audio?.codec_name ?? null,
    hasAudio: Boolean(audio),
    audioStreams: payload.streams?.filter((stream) => stream.codec_type === 'audio').length ?? 0,
    sampleRate: audio?.sample_rate ? Number(audio.sample_rate) : null,
    channels: audio?.channels ?? null,
    container: format.format_name ?? null,
    fileFormat: format.format_long_name ?? null,
    frameRate: parseFrameRate(video.avg_frame_rate) ?? parseFrameRate(video.r_frame_rate),
    variableFrameRate: parseFrameRate(video.avg_frame_rate) !== null && parseFrameRate(video.r_frame_rate) !== null && Math.abs(parseFrameRate(video.avg_frame_rate) - parseFrameRate(video.r_frame_rate)) > 0.02,
    bitrate: Number(format.bit_rate ?? 0) || null,
    creationTime: format.tags?.creation_time ?? video.tags?.creation_time ?? null,
    pixelFormat: video.pix_fmt ?? null,
    aspectRatio: `${video.width}:${video.height}`,
    sizeBytes: (await stat(filePath)).size,
  };
  return validateMetadata(metadata);
}

export async function* readChunks(command, args, { timeoutMs = 10 * 60_000, signal } = {}) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal });
  let stderr = Buffer.alloc(0);
  child.stderr.on('data', (chunk) => { stderr = tail(stderr, chunk); });
  let timer;
  const closed = new Promise((resolvePromise, reject) => {
    child.once('error', reject);
    child.once('close', (code, signalName) => resolvePromise({ code, signalName }));
    timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  });
  try {
    for await (const chunk of child.stdout) yield chunk;
    const result = await closed;
    if (result.code !== 0) throw new Error(`${command} failed (${result.signalName ?? result.code}): ${stderr.toString('utf8').trim() || 'unsupported or damaged media'}`);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  }
}

async function* readFrames(command, args, width, height, { timeoutMs = 10 * 60_000, signal } = {}) {
  let carry = Buffer.alloc(0);
  const frameBytes = width * height;
  for await (const chunk of readChunks(command, args, { timeoutMs, signal })) {
    const combined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let offset = 0;
    while (combined.length - offset >= frameBytes) {
      yield Buffer.from(combined.subarray(offset, offset + frameBytes));
      offset += frameBytes;
    }
    carry = Buffer.from(combined.subarray(offset));
  }
  if (carry.length) throw new Error(`FFmpeg returned a truncated frame (${carry.length} of ${frameBytes} bytes)`);
}

export async function generatePoster(sourcePath, posterPath) {
  await generateClipPreview(sourcePath, 0, posterPath);
}

// One representative still frame used as the preview image of a rendered clip.
export async function generateClipPreview(sourcePath, atTime, previewPath) {
  await mkdir(dirname(previewPath), { recursive: true });
  await runProcess('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(Math.max(0, Number(atTime) || 0)), '-i', resolve(sourcePath), '-frames:v', '1', '-vf', 'scale=640:-2:force_original_aspect_ratio=decrease', '-q:v', '4', resolve(previewPath)], { timeoutMs: 60_000 });
  const info = await stat(previewPath);
  if (info.size < 100) throw new Error('Preview generation produced an invalid image');
}

export const EXPORT_QUALITY_PRESETS = Object.freeze({
  high: { label: 'High', crf: 18, preset: 'slow' },
  balanced: { label: 'Balanced', crf: 20, preset: 'medium' },
  compact: { label: 'Compact', crf: 23, preset: 'medium' },
});

export function resolveExportQuality(quality) {
  const key = quality ?? 'balanced';
  const preset = EXPORT_QUALITY_PRESETS[key];
  if (!preset) throw new Error(`Unsupported export quality: ${key}. Choose one of ${Object.keys(EXPORT_QUALITY_PRESETS).join(', ')}`);
  return { key, ...preset };
}

async function sampleVisualSignals(filePath, duration, signal) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-i', resolve(filePath), '-map', '0:v:0',
    '-vf', `fps=1,scale=${VIDEO_SAMPLE_WIDTH}:${VIDEO_SAMPLE_HEIGHT}:flags=area,format=gray`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
  ];
  const frames = [];
  let previousPixels = null;
  let index = 0;
  for await (const frame of readFrames('ffmpeg', args, VIDEO_SAMPLE_WIDTH, VIDEO_SAMPLE_HEIGHT, { signal })) {
    let motion = 0;
    if (previousPixels) {
      let difference = 0;
      for (let i = 0; i < frame.length; i++) difference += Math.abs(frame[i] - previousPixels[i]);
      motion = difference / (frame.length * 255);
    }
    frames.push({ time: Math.min(index, duration), motion });
    previousPixels = frame;
    index++;
  }
  if (!frames.length) throw new Error('No decodable video frames were found');
  // A brief flash creates two adjacent cuts (into and out of the flash); suppress that pair.
  const sceneThreshold = 0.24;
  const sceneChanges = frames.map(() => false);
  for (let i = 1; i < frames.length; i++) {
    const current = frames[i].motion;
    const next = frames[i + 1]?.motion ?? 0;
    if (current >= sceneThreshold && next < sceneThreshold * 0.62) sceneChanges[i] = true;
    if (current >= sceneThreshold && next >= sceneThreshold && i + 1 < frames.length) sceneChanges[i] = true;
  }
  return { frames, sceneChanges };
}

async function sampleAudioSignals(filePath, hasAudio, duration, signal) {
  if (!hasAudio) return { levels: [], warning: 'No audio stream is present; audio activity signals are unavailable.' };
  const args = ['-hide_banner', '-loglevel', 'error', '-i', resolve(filePath), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'];
  const sampleBytes = 8000 * 2;
  const levels = [];
  let carry = Buffer.alloc(0);
  for await (const chunk of readChunks('ffmpeg', args, { signal })) {
    const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let offset = 0;
    while (data.length - offset >= sampleBytes) {
      let sum = 0;
      for (let i = offset; i < offset + sampleBytes; i += 2) {
        const sample = data.readInt16LE(i) / 32768;
        sum += sample * sample;
      }
      const rms = Math.sqrt(sum / 8000);
      levels.push({ time: levels.length, value: Math.max(0, Math.min(1, (20 * Math.log10(Math.max(rms, 1e-5)) + 60) / 60)) });
      offset += sampleBytes;
    }
    carry = Buffer.from(data.subarray(offset));
  }
  if (carry.length > 1) {
    let sum = 0;
    const count = Math.floor(carry.length / 2);
    for (let i = 0; i < count * 2; i += 2) { const sample = carry.readInt16LE(i) / 32768; sum += sample * sample; }
    levels.push({ time: levels.length, value: Math.max(0, Math.min(1, (20 * Math.log10(Math.max(Math.sqrt(sum / count), 1e-5)) + 60) / 60)) });
  }
  return { levels: levels.filter((row) => row.time <= duration), warning: null };
}

export async function analyzeMedia(filePath, metadata, { onProgress = () => {}, signal } = {}) {
  onProgress({ stage: 'PREPARING', progress: 12, message: 'Sampling frames and preparing the preview analysis.' });
  const visual = await sampleVisualSignals(filePath, metadata.duration, signal);
  onProgress({ stage: 'ANALYSING', progress: 45, message: 'Decoded visual samples; measuring motion and shot transitions.' });
  const audio = await sampleAudioSignals(filePath, metadata.hasAudio, metadata.duration, signal);
  const signals = visual.frames.map((frame, index) => {
    const audioFrame = audio.levels[Math.round(frame.time)];
    return { time: frame.time, motion: frame.motion, sceneChange: visual.sceneChanges[index], audio: audioFrame?.value ?? 0 };
  });
  const warnings = [audio.warning, 'Automatic people detection is available through the vision pipeline when its model runtime is installed; otherwise mark a target region in Clip Studio to run the template tracker. Speech, laughter, applause, and semantic events are not classified.'].filter(Boolean);
  return { signals, warnings, sampledFrames: visual.frames.length, audioSamples: audio.levels.length, analyzedAt: new Date().toISOString() };
}

async function grayFrameAt(sourcePath, time) {
  const { stdout } = await runProcess('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', String(time), '-i', resolve(sourcePath), '-frames:v', '1', '-vf', `scale=${TRACK_WIDTH}:${TRACK_HEIGHT}:flags=area,format=gray`, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { timeoutMs: 60_000, maxOutput: TRACK_WIDTH * TRACK_HEIGHT + 1024 });
  if (stdout.length !== TRACK_WIDTH * TRACK_HEIGHT) throw new Error('Could not decode the selected tracking frame');
  return stdout;
}

export async function trackManualSubject(sourcePath, { region, seedTime, start, end, sourceWidth, sourceHeight, onProgress = () => {}, signal }) {
  if (![region?.x, region?.y, region?.width, region?.height, seedTime, start, end].every(Number.isFinite)) throw new Error('Tracking region and times must be numeric');
  if (region.x < 0 || region.y < 0 || region.width <= 0 || region.height <= 0 || region.x + region.width > 1 || region.y + region.height > 1) throw new Error('Tracking region must fit inside the normalized video frame');
  if (start < 0 || end <= start || seedTime < start || seedTime > end) throw new Error('Tracking times are outside the selected clip');
  const seed = await grayFrameAt(sourcePath, seedTime);
  const x = Math.max(0, Math.min(TRACK_WIDTH - 2, Math.round(region.x * TRACK_WIDTH)));
  const y = Math.max(0, Math.min(TRACK_HEIGHT - 2, Math.round(region.y * TRACK_HEIGHT)));
  const templateWidth = Math.max(2, Math.min(TRACK_WIDTH - x, Math.round(region.width * TRACK_WIDTH)));
  const templateHeight = Math.max(2, Math.min(TRACK_HEIGHT - y, Math.round(region.height * TRACK_HEIGHT)));
  if (templateWidth < 2 || templateHeight < 2 || templateWidth >= TRACK_WIDTH || templateHeight >= TRACK_HEIGHT) throw new Error('Select a smaller subject region with visible background around it');
  const template = Buffer.alloc(templateWidth * templateHeight);
  for (let row = 0; row < templateHeight; row++) seed.copy(template, row * templateWidth, (y + row) * TRACK_WIDTH + x, (y + row) * TRACK_WIDTH + x + templateWidth);

  const duration = end - start;
  const args = ['-hide_banner', '-loglevel', 'error', '-ss', String(start), '-i', resolve(sourcePath), '-t', String(duration), '-map', '0:v:0', '-vf', `fps=2,scale=${TRACK_WIDTH}:${TRACK_HEIGHT}:flags=area,format=gray`, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'];
  const keyframes = [];
  let previous = { x, y };
  let index = 0;
  for await (const frame of readFrames('ffmpeg', args, TRACK_WIDTH, TRACK_HEIGHT, { signal })) {
    if (index % 2 === 0) onProgress({ stage: 'TRACKING', progress: Math.min(95, Math.round(index / Math.max(1, duration * 2) * 100)), message: `Tracking sampled frame ${index + 1}.` });
    const match = index === 0 ? { x, y, confidence: 1 } : matchTemplate(frame, TRACK_WIDTH, TRACK_HEIGHT, template, templateWidth, templateHeight, previous, matchRadius(index, duration));
    if (match.confidence >= 0.18) previous = { x: match.x, y: match.y };
    keyframes.push({
      time: Math.min(end, start + index / 2),
      x: Math.round(match.x * sourceWidth / TRACK_WIDTH),
      y: Math.round(match.y * sourceHeight / TRACK_HEIGHT),
      width: Math.max(1, Math.round(templateWidth * sourceWidth / TRACK_WIDTH)),
      height: Math.max(1, Math.round(templateHeight * sourceHeight / TRACK_HEIGHT)),
      confidence: match.confidence,
    });
    index++;
  }
  if (!keyframes.length) throw new Error('No frames were decoded for subject tracking');
  if (keyframes.length < 2) keyframes.push({ ...keyframes[0], time: end });
  return { id: crypto.randomUUID(), method: 'grayscale_template_match', targetSource: 'operator-selected region', templateSize: { width: templateWidth, height: templateHeight }, keyframes, meanConfidence: keyframes.reduce((sum, p) => sum + p.confidence, 0) / keyframes.length, warnings: keyframes.some((p) => p.confidence < 0.35) ? ['Low-confidence matches are retained as warnings; inspect the track before export.'] : [], generatedAt: new Date().toISOString() };
}

function matchRadius(index, duration) { return index % 10 === 0 || duration > 120 ? 48 : 28; }

function expressionFor(keyframes, property, start) {
  const points = keyframes.map((point) => ({ time: Math.max(0, point.time - start), value: point[property] }));
  if (points.length === 1) return String(Math.round(points[0].value));
  let expression = String(Math.round(points.at(-1).value));
  for (let i = points.length - 2; i >= 0; i--) {
    const left = points[i];
    const right = points[i + 1];
    const span = Math.max(0.001, right.time - left.time);
    const interpolation = `${left.value}+(${right.value}-${left.value})*(t-${left.time})/${span}`;
    expression = `if(lt(t\\,${right.time})\\,${interpolation}\\,${expression})`;
  }
  return expression;
}

export async function renderClip({ sourcePath, destinationPath, candidate, cropPlan, aspect, hasAudio, quality = 'balanced', signal, onProgress = () => {} }) {
  const out = resolve(destinationPath);
  await mkdir(dirname(out), { recursive: true });
  const outputSize = { '9:16': '1080:1920', '1:1': '1080:1080', '16:9': '1920:1080' }[aspect];
  if (!outputSize) throw new Error(`Unsupported output ratio ${aspect}`);
  if (!cropPlan?.keyframes?.length) throw new Error('A reviewed crop plan is required before rendering');
  const qualityPreset = resolveExportQuality(quality);
  const x = expressionFor(cropPlan.keyframes, 'x', candidate.start);
  const y = expressionFor(cropPlan.keyframes, 'y', candidate.start);
  const filter = `crop=${cropPlan.cropWidth}:${cropPlan.cropHeight}:x=${x}:y=${y},scale=${outputSize}:flags=lanczos,setsar=1`;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y', '-ss', String(candidate.start), '-i', resolve(sourcePath), '-t', String(candidate.end - candidate.start),
    '-map', '0:v:0', ...(hasAudio ? ['-map', '0:a:0?'] : []), '-vf', filter,
    '-c:v', 'libx264', '-preset', qualityPreset.preset, '-crf', String(qualityPreset.crf), '-pix_fmt', 'yuv420p',
    ...(hasAudio ? ['-c:a', 'aac', '-b:a', '160k'] : ['-an']), '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', out,
  ];
  onProgress({ stage: 'RENDERING', progress: 5, message: 'Rendering the reviewed clip with the selected crop path.' });
  await runProcess('ffmpeg', args, {
    timeoutMs: Math.max(10 * 60_000, (candidate.end - candidate.start) * 60_000), signal,
    maxOutput: 1024 * 1024, durationSeconds: candidate.end - candidate.start,
    onProgress: ({ progress }) => onProgress({ stage: 'RENDERING', progress: 5 + progress * 0.82, message: `FFmpeg rendered ${Math.round(progress)}% of the selected clip.` }),
  });
  onProgress({ stage: 'VALIDATING', progress: 92, message: 'Checking the encoded video and audio streams.' });
  const actual = await probeMedia(out);
  const [expectedWidth, expectedHeight] = outputSize.split(':').map(Number);
  const duration = candidate.end - candidate.start;
  if (actual.width !== expectedWidth || actual.height !== expectedHeight) throw new Error(`Output resolution mismatch: expected ${expectedWidth}x${expectedHeight}, got ${actual.width}x${actual.height}`);
  if (Math.abs(actual.duration - duration) > Math.max(1, 2 / (actual.frameRate ?? 25))) throw new Error(`Output duration mismatch: expected about ${duration}s, got ${actual.duration}s`);
  if (hasAudio && !actual.hasAudio) throw new Error('The source contains audio but the rendered output has no audio stream');
  await runProcess('ffmpeg', ['-hide_banner', '-v', 'error', '-i', out, '-f', 'null', '-'], { timeoutMs: 10 * 60_000, maxOutput: 64 * 1024 });
  const file = await stat(out);
  if (!file.isFile() || file.size === 0) throw new Error('Rendered output is empty or unreadable');
  return { path: out, sizeBytes: file.size, metadata: actual, validatedAt: new Date().toISOString() };
}

export function sourceExtension(fileName) {
  const ext = extname(basename(String(fileName ?? ''))).toLowerCase();
  return /^[.][a-z0-9]{1,8}$/.test(ext) ? ext : '.media';
}
