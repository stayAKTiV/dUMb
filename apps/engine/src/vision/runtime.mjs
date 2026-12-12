import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

export const VISION_MODEL_INFO = Object.freeze({
  library: '@vladmandic/human',
  libraryVersion: '3.3.6',
  detectorModel: { name: 'centernet', family: 'COCO object detection (person class)', licence: 'Apache-2.0' },
  poseModel: { name: 'movenet-lightning', family: 'COCO 17-keypoint 2D pose', licence: 'Apache-2.0' },
  distribution: 'model weights are bundled inside the pinned @vladmandic/human npm package; no runtime downloads',
});

let runtimePromise = null;

function requiredHumanModule() {
  try {
    return require('@vladmandic/human');
  } catch (error) {
    throw new Error('The vision runtime dependency @vladmandic/human is not installed. Run the package manager install for apps/engine. (' + error.message + ')');
  }
}

function bundledModelsDir(humanMainPath) {
  const modelsDir = join(dirname(humanMainPath), '..', 'models');
  for (const model of ['centernet.json', 'movenet-lightning.json']) {
    if (!existsSync(join(modelsDir, model))) {
      throw new Error('Bundled vision model ' + model + ' was not found in the installed @vladmandic/human package (' + modelsDir + ')');
    }
  }
  return modelsDir;
}

function wasmPathIfAvailable() {
  try {
    const packageJsonPath = require.resolve('@tensorflow/tfjs-backend-wasm/package.json');
    const dist = join(dirname(packageJsonPath), 'dist');
    return existsSync(join(dist, 'tfjs-backend-wasm-simd.wasm')) ? dist + '/' : null;
  } catch {
    return null;
  }
}

function visionConfig(backend, modelsDir, options) {
  return {
    backend,
    debug: false,
    async: true,
    warmup: 'none',
    cacheSensitivity: 0,
    deallocate: true,
    modelBasePath: pathToFileURL(modelsDir).href + '/',
    wasmPath: backend === 'wasm' ? wasmPathIfAvailable() : '',
    filter: { enabled: false },
    face: { enabled: false },
    hand: { enabled: false },
    gesture: { enabled: false },
    segmentation: { enabled: false },
    object: { enabled: true, modelPath: 'centernet.json', minConfidence: options.objectConfidence, maxDetected: 10, skipFrames: 0, skipTime: 0 },
    body: { enabled: true, modelPath: 'movenet-lightning.json', minConfidence: 0.3, maxDetected: 1, skipFrames: 0, skipTime: 0 },
  };
}

async function initRuntime(options) {
  const humanModule = requiredHumanModule();
  const Human = humanModule.Human ?? humanModule.default?.Human;
  const tf = humanModule.tf ?? humanModule.default?.tf ?? null;
  if (typeof Human !== 'function' || !tf) {
    throw new Error('The installed @vladmandic/human build does not expose its Human class and bundled tfjs runtime');
  }
  const modelsDir = bundledModelsDir(require.resolve('@vladmandic/human'));
  const hasWasmFiles = wasmPathIfAvailable();
  const candidates = options.backend ? [options.backend] : (hasWasmFiles ? ['tensorflow', 'wasm', 'cpu'] : ['tensorflow', 'cpu']);
  const failures = [];
  for (const backend of candidates) {
    try {
      const human = new Human(visionConfig(backend, modelsDir, options));
      const probe = tf.zeros([64, 64, 3], 'int32');
      try { await human.detect(probe); } finally { probe.dispose?.(); }
      return { human, tf, backend, modelsDir, info: { ...VISION_MODEL_INFO, backend } };
    } catch (error) {
      failures.push(backend + ': ' + (error?.message ?? error));
    }
  }
  throw new Error('The vision model runtime could not initialize on this machine (' + failures.join(' | ') + ')');
}

// Reusable, memoized model initialization: one runtime instance per engine process.
export function getVisionRuntime(options = {}) {
  if (!runtimePromise) {
    runtimePromise = initRuntime(options).catch((error) => {
      runtimePromise = null;
      throw error;
    });
  }
  return runtimePromise;
}

// Runs one inference pass over a raw RGB24 frame and extracts person detections
// (CenterNet, multiple people) plus the single-pose estimate (MoveNet-Lightning).
export async function detectVisionFrame(runtime, rgbBuffer, width, height) {
  const { human, tf } = runtime;
  const expected = width * height * 3;
  if (!Buffer.isBuffer(rgbBuffer) || rgbBuffer.length !== expected) {
    throw new Error('RGB frame buffer must contain exactly ' + expected + ' bytes for ' + width + 'x' + height);
  }
  const tensor = tf.tensor3d(new Uint8Array(rgbBuffer.buffer, rgbBuffer.byteOffset, rgbBuffer.length), [height, width, 3], 'int32');
  try {
    const result = await human.detect(tensor);
    const persons = (result?.object ?? [])
      .filter((item) => item && item.label === 'person' && Number.isFinite(item.score) && Array.isArray(item.boxRaw))
      .map((item) => ({
        box: { x: item.boxRaw[0], y: item.boxRaw[1], width: item.boxRaw[2], height: item.boxRaw[3] },
        confidence: Math.max(0, Math.min(1, item.score)),
      }))
      .filter((person) => person.box.width > 0.001 && person.box.height > 0.001);
    const pose = (result?.body ?? []).find((item) => item && Array.isArray(item.keypoints) && item.keypoints.length > 0) ?? null;
    return { persons, pose };
  } finally {
    tensor.dispose();
  }
}
