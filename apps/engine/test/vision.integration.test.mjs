import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { probeMedia, renderClip } from '../src/media.mjs';
import { generateCropPlan } from '../src/core.mjs';
import { detectPeopleInSource, trackPerformerInWindow, visionOptions } from '../src/vision/pipeline.mjs';
import { validateVisionTrack } from '../src/vision/contract.mjs';
import { getVisionRuntime } from '../src/vision/runtime.mjs';

const require = createRequire(import.meta.url);
const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
let modelAvailable = false;
// @vladmandic/human does not export ./package.json in its exports map, so a
// package.json resolve check fails even when the library is correctly installed.
// Probe the actual module entry point instead: resolve the main entry and confirm
// the Human class is loadable (or that its wasm fallback build exists).
try {
  const humanEntry = require.resolve('@vladmandic/human');
  try {
    const humanModule = require(humanEntry);
    modelAvailable = typeof (humanModule.Human ?? humanModule.default?.Human) === 'function';
  } catch {
    const { existsSync } = await import('node:fs');
    const { dirname, join } = await import('node:path');
    modelAvailable = existsSync(join(dirname(humanEntry), 'human.node-wasm.js'));
  }
} catch {}
const enabled = process.env.DUMB_VISION_INTEGRATION === '1';
const skipReason = !enabled
  ? 'set DUMB_VISION_INTEGRATION=1 to run the real-footage vision integration test'
  : !ffmpegAvailable || !ffprobeAvailable
    ? 'ffmpeg and ffprobe must be installed and discoverable on PATH'
    : !modelAvailable
      ? 'the pinned @vladmandic/human dependency must be installed'
      : false;

// Properly licensed Pexels footage (Pexels licence, no attribution required).
const CLIPS = {
  dancer: [
    'https://videos.pexels.com/video-files/4540398/4540398-hd_1080_1920_25fps.mp4',
    'https://videos.pexels.com/video-files/4540398/4540398-sd_540_960_25fps.mp4',
    'https://videos.pexels.com/video-files/4540398/4540398-sd_360_640_25fps.mp4',
  ],
  crowd: [
    'https://videos.pexels.com/video-files/1721294/1721294-hd_1920_1080_25fps.mp4',
    'https://videos.pexels.com/video-files/1721294/1721294-hd_1280_720_25fps.mp4',
    'https://videos.pexels.com/video-files/1721294/1721294-sd_960_540_25fps.mp4',
  ],
};

async function downloadClip(urls, destination) {
  let lastError = null;
  for (const url of urls) {
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
      if (!response.ok) { lastError = new Error(url + ' responded HTTP ' + response.status); continue; }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length < 100_000) { lastError = new Error(url + ' returned only ' + buffer.length + ' bytes'); continue; }
      await writeFile(destination, buffer);
      return { url, bytes: buffer.length };
    } catch (error) { lastError = error; }
  }
  throw new Error('Could not download the licensed Pexels test footage after trying ' + urls.length + ' URLs. Last error: ' + (lastError?.message ?? 'none'));
}

test('real model inference: detect, select, follow, plan and render a real performer', { skip: skipReason, timeout: 900_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-vision-integration-'));
  t.after(async () => { await rm(workspace, { recursive: true, force: true }); });

  const runtime = await getVisionRuntime(visionOptions());
  assert.ok(runtime.info.library, 'vision runtime initialized');

  const dancerPath = join(workspace, 'dancer.mp4');
  const dancerDownload = await downloadClip(CLIPS.dancer, dancerPath);
  assert.ok(dancerDownload.bytes > 100_000);
  const dancerMeta = await probeMedia(dancerPath);
  assert.ok(dancerMeta.height >= dancerMeta.width, 'the dancer fixture is expected to be portrait footage');

  const detection = await detectPeopleInSource({
    sourcePath: dancerPath, duration: dancerMeta.duration,
    sourceWidth: dancerMeta.width, sourceHeight: dancerMeta.height,
    options: { ...visionOptions(), sampleFps: 1, inputWidth: 224, maxFrames: 40 },
  });
  assert.ok(detection.subjects.length >= 1, 'at least one person must be detected in real footage; got ' + detection.subjects.length);
  assert.ok(detection.subjects[0].meanConfidence > 0.3, 'detections need usable confidence');
  const subject = detection.subjects[0];

  const end = Math.min(dancerMeta.duration - 0.4, 8);
  const track = await trackPerformerInWindow({
    sourcePath: dancerPath, start: 0, end,
    sourceWidth: dancerMeta.width, sourceHeight: dancerMeta.height, subject,
  });
  assert.equal(track.subjectId, subject.id);
  assert.equal(track.method, 'vision_pose_tracking');
  assert.ok(track.keyframes.length >= 4, 'a timestamped body-follow path is required');
  assert.ok(track.meanConfidence > 0, 'tracking confidence must be reported');
  assert.ok(track.landmarkFrames >= 1, 'pose landmarks must be produced on at least some frames of a full-body performer');

  const keyframes = validateVisionTrack(track.keyframes, { sourceWidth: dancerMeta.width, sourceHeight: dancerMeta.height });
  const outputs = {};
  for (const aspect of ['9:16', '1:1', '16:9']) {
    const plan = generateCropPlan(keyframes, { sourceWidth: dancerMeta.width, sourceHeight: dancerMeta.height, aspect, mode: 'full_body_fit' });
    assert.equal(plan.aspect, aspect);
    assert.ok(plan.keyframes.length >= 2);
    outputs[aspect] = plan;
  }

  const renderAspect = '9:16';
  const outputPath = join(workspace, 'export-' + renderAspect.replace(':', 'x') + '.mp4');
  const result = await renderClip({
    sourcePath: dancerPath, destinationPath: outputPath,
    candidate: { start: 0, end }, cropPlan: outputs[renderAspect], aspect: renderAspect,
    hasAudio: dancerMeta.hasAudio,
  });
  const file = await stat(result.path);
  assert.ok(file.size > 10_000, 'the rendered export must contain real encoded data');
  assert.equal(result.metadata.width, 1080);
  assert.equal(result.metadata.height, 1920);
  const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', result.path, '-f', 'null', '-'], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(decode.status, 0, 'the export must fully decode; stderr: ' + decode.stderr);

  const crowdPath = join(workspace, 'crowd.mp4');
  await downloadClip(CLIPS.crowd, crowdPath);
  const crowdMeta = await probeMedia(crowdPath);
  const crowdDetection = await detectPeopleInSource({
    sourcePath: crowdPath, duration: Math.min(crowdMeta.duration, 12),
    sourceWidth: crowdMeta.width, sourceHeight: crowdMeta.height,
    options: { ...visionOptions(), sampleFps: 0.5, inputWidth: 224, maxFrames: 40 },
  });
  assert.ok(crowdDetection.subjects.length >= 2, 'multiple people must be detected in a multi-person scene; got ' + crowdDetection.subjects.length);
  const ids = new Set(crowdDetection.frames.flatMap((frame) => frame.people.map((person) => person.subjectId)));
  assert.ok(ids.size >= 2, 'detected people must keep distinct subject references');
});
