import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as tf from '@tensorflow/tfjs';
import { MOVENET_MODEL } from './model-manifest.mjs';

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export async function loadVerifiedModelArtifacts(directory) {
  const files = new Map();
  for (const [name, expected] of Object.entries(MOVENET_MODEL.files)) {
    const buffer = await readFile(join(directory, name));
    if (buffer.length !== expected.bytes || sha256(buffer) !== expected.sha256) throw new Error(`MoveNet model integrity check failed for ${name}`);
    files.set(name, buffer);
  }
  const model = JSON.parse(files.get('model.json').toString('utf8'));
  const weightGroups = model.weightsManifest;
  if (model.format !== 'graph-model' || !Array.isArray(weightGroups) || weightGroups.length !== 1) throw new Error('Installed MoveNet version is not the expected graph model');
  const declared = weightGroups.flatMap((group) => group.paths ?? []).slice().sort();
  const expected = Object.keys(MOVENET_MODEL.files).filter((name) => name.endsWith('.bin')).sort();
  if (JSON.stringify(declared) !== JSON.stringify(expected)) throw new Error('Installed MoveNet weights do not match the pinned shard list');
  const weightSpecs = weightGroups.flatMap((group) => group.weights ?? []);
  const joined = Buffer.concat(weightGroups.flatMap((group) => group.paths ?? []).map((name) => files.get(name)));
  const weightData = joined.buffer.slice(joined.byteOffset, joined.byteOffset + joined.byteLength);
  return { modelTopology: model.modelTopology, weightSpecs, weightData };
}

export async function loadMoveNetDetector(directory) {
  const artifacts = await loadVerifiedModelArtifacts(directory);
  await tf.setBackend('cpu');
  await tf.ready();
  const { createDetector, SupportedModels, movenet } = await import('@tensorflow-models/pose-detection');
  const modelUrl = tf.io.fromMemory(artifacts);
  const detector = await createDetector(SupportedModels.MoveNet, {
    modelType: movenet.modelType.MULTIPOSE_LIGHTNING,
    modelUrl,
    minPoseScore: 0.15,
    multiPoseMaxDimension: MOVENET_MODEL.maxDimension,
    enableTracking: false,
  });
  return { detector, backend: tf.getBackend() };
}
