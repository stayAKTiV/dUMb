import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

// tfjs loads graph models through fetch(); Node's fetch cannot read file:// URLs
// or plain filesystem paths, so bundled models would silently fail to load on the
// wasm build. This shim serves local model files before delegating to native fetch.
let fetchShimInstalled = false;
function installLocalModelFetchShim() {
  if (fetchShimInstalled || typeof globalThis.fetch !== 'function') return;
  const nativeFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    let filePath = null;
    if (url.startsWith('file:')) filePath = fileURLToPath(url);
    else if (url.startsWith('/')) filePath = url;
    if (filePath) {
      try {
        await stat(filePath);
        const data = await readFile(filePath);
        const contentType = url.endsWith('.json') ? 'application/json' : 'application/octet-stream';
        return new Response(data, { status: 200, headers: { 'content-type': contentType } });
      } catch (error) {
        return new Response('local model file unavailable (' + (error?.code ?? error) + ')', { status: 404 });
      }
    }
    return nativeFetch(input, init);
  };
  fetchShimInstalled = true;
}

export const VISION_MODEL_INFO = Object.freeze({
  library: '@vladmandic/human',
  libraryVersion: '3.3.6',
  detectorModel: { name: 'centernet', family: 'COCO object detection (person class)', licence: 'Apache-2.0' },
  poseModel: { name: 'movenet-lightning', family: 'COCO 17-keypoint 2D pose', licence: 'Apache-2.0' },
  distribution: 'model weights are bundled inside the pinned @vladmandic/human npm package; no runtime downloads',
});

let runtimePromise = null;

// Resolves the @vladmandic/human module. The default entry (human.node.js) hard-depends
// on the native @tensorflow/tfjs-node package; when that is unavailable we fall back to
// the pure-wasm node build shipped in the same package. The subpath is not listed in the
// package "exports" map, so it is resolved from the directory of the main entry.
function requiredHumanModule() {
  try {
    return require('@vladmandic/human');
  } catch (mainError) {
    try {
      const mainEntry = require.resolve('@vladmandic/human');
      const wasmBuild = join(dirname(mainEntry), 'human.node-wasm.js');
      if (existsSync(wasmBuild)) return require(wasmBuild);
    } catch {
      // fall through to the descriptive main-entry error
    }
    throw new Error('The vision runtime dependency @vladmandic/human is not installed. Run the package manager install for apps/engine. (' + mainError.message + ')');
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
  if (typeof Human !== 'function') {
    throw new Error('The installed @vladmandic/human build does not expose its Human class');
  }
  installLocalModelFetchShim();
  const modelsDir = bundledModelsDir(require.resolve('@vladmandic/human'));
  const hasWasmFiles = wasmPathIfAvailable();
  const candidates = options.backend ? [options.backend] : (hasWasmFiles ? ['tensorflow', 'wasm', 'cpu'] : ['tensorflow', 'cpu']);
  const failures = [];
  for (const backend of candidates) {
    try {
      const human = new Human(visionConfig(backend, modelsDir, options));
      const tf = humanModule.tf ?? human.tf ?? humanModule.default?.tf ?? null;
      if (!tf) throw new Error('the human build does not expose its bundled tfjs runtime');
      await tf.ready();
      let settled = tf.getBackend?.() ?? null;
      if (settled !== backend && typeof tf.setBackend === 'function') {
        settled = await tf.setBackend(backend).then(() => tf.getBackend()).catch(() => null);
        if (settled !== backend) throw new Error('tfjs settled on backend "' + settled + '" instead of "' + backend + '"');
      }
      const probe = tf.zeros([64, 64, 3], 'int32');
      try { await human.detect(probe); } finally { probe.dispose?.(); }
      if (tf.getBackend?.() !== backend) throw new Error('tfjs settled on backend "' + tf.getBackend?.() + '" instead of "' + backend + '"');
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
      .filter((item) => item && item.label === 'person' && Number.isFinite(item.score) && Array.isArray(item.boxRaw) && item.boxRaw.every(Number.isFinite))
      .map((item) => {
        const [rawX, rawY, rawW, rawH] = item.boxRaw;
        const x = Math.max(0, Math.min(1, rawX));
        const y = Math.max(0, Math.min(1, rawY));
        const right = Math.max(0, Math.min(1, rawX + rawW));
        const bottom = Math.max(0, Math.min(1, rawY + rawH));
        return { box: { x, y, width: right - x, height: bottom - y }, confidence: Math.max(0, Math.min(1, item.score)) };
      })
      .filter((person) => person.box.width > 0.001 && person.box.height > 0.001);
    const pose = (result?.body ?? []).find((item) => item && Array.isArray(item.keypoints) && item.keypoints.length > 0) ?? null;
    return { persons, pose };
  } finally {
    tensor.dispose();
  }
}
