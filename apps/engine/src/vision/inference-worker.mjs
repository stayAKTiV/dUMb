import { parentPort, workerData } from 'node:worker_threads';
import * as tf from '@tensorflow/tfjs';
import { loadMoveNetDetector } from './model.mjs';

const KEYPOINT_NAMES = [
  'nose', 'left_eye', 'right_eye', 'left_ear', 'right_ear',
  'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow',
  'left_wrist', 'right_wrist', 'left_hip', 'right_hip',
  'left_knee', 'right_knee', 'left_ankle', 'right_ankle',
];

let detector;
let work = Promise.resolve();

function finite(value, fallback = 0) { return Number.isFinite(value) ? value : fallback; }

async function initialize() {
  const loaded = await loadMoveNetDetector(workerData.modelDirectory);
  detector = loaded.detector;
  parentPort.postMessage({ type: 'ready', backend: loaded.backend });
}

async function detect(message) {
  const pixels = new Uint8Array(message.frame.buffer, message.frame.byteOffset, message.frame.byteLength);
  const image = tf.tensor3d(pixels, [message.height, message.width, 3], 'int32');
  try {
    const poses = await detector.estimatePoses(image, { maxPoses: 6, flipHorizontal: false });
    const detections = poses.map((pose) => {
      const box = pose.box;
      const keypoints = pose.keypoints ?? [];
      const boxX = finite(box?.xMin, Math.min(...keypoints.map((point) => point.x)));
      const boxY = finite(box?.yMin, Math.min(...keypoints.map((point) => point.y)));
      const boxRight = finite(box?.xMax, Math.max(...keypoints.map((point) => point.x)));
      const boxBottom = finite(box?.yMax, Math.max(...keypoints.map((point) => point.y)));
      return {
        subjectClass: 'person',
        confidence: finite(pose.score),
        boundingBox: { x: boxX, y: boxY, width: Math.max(0, boxRight - boxX), height: Math.max(0, boxBottom - boxY) },
        pose: {
          landmarks: KEYPOINT_NAMES.map((name, index) => {
            const point = keypoints[index];
            return { name: point?.name ?? name, x: finite(point?.x), y: finite(point?.y), confidence: finite(point?.score) };
          }),
        },
      };
    });
    parentPort.postMessage({ type: 'result', id: message.id, detections });
  } finally {
    image.dispose();
  }
}

parentPort.on('message', (message) => {
  if (message.type !== 'frame') return;
  work = work.then(() => detect(message)).catch((error) => parentPort.postMessage({ type: 'request-error', id: message.id, error: error.message }));
});

try {
  await initialize();
} catch (error) {
  parentPort.postMessage({ type: 'startup-error', error: error.message });
}
