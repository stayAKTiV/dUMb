# Model Selection — Visual Intelligence Core (Build 02)

Status: IMPLEMENTED AND VERIFIED (selection + pins; real-inference verification runs in the integration test).

## Selected stack

| Component | Choice | Version | Licence |
| --- | --- | --- | --- |
| Runtime library | @vladmandic/human | 3.3.6 (pinned exact) | MIT |
| Person detector | CenterNet (COCO classes, "person" label) | bundled in package | Apache-2.0 (weights) |
| Pose estimator | MoveNet-Lightning (17 COCO keypoints, single pose) | bundled in package | Apache-2.0 (weights) |
| Multi-person tracking | In-repo deterministic MultiPersonTracker | this repository | project licence |
| Optional CPU acceleration | @tensorflow/tfjs-backend-wasm | 4.22.0 (pinned) | Apache-2.0 |

## Licence evidence (verified against the npm registry, December 2026)

- @vladmandic/human 3.3.6: registry metadata reports licence MIT, engines node >= 14, and zero runtime dependencies; the Node entry point is dist/human.node.js with the tfjs runtime bundled.
- Model weights (centernet.json/.bin, movenet-lightning.json/.bin) are shipped inside the npm tarball under models/. No weights are downloaded at runtime, so supply-chain and redistribution terms reduce to: MIT for the library code plus the Apache-2.0 model-weight terms carried by the package. Commercial use is permitted by both.
- @tensorflow/tfjs-backend-wasm 4.22.0: Apache-2.0.
- No paid hosted inference service is used. All inference is local and offline after install.

## Why these over the alternatives

- MediaPipe Pose (BlazePose): capable, but its supported runtimes (Python/mediapipe, or browser wasm via Google-hosted files) do not fit a Node 22 ESM engine cleanly, and runtime model downloads come from Google hosting. Single-person focus.
- ONNX Runtime + YOLOv8-pose: permissively licensed, but weight redistribution terms vary by repository and onnxruntime-node adds a large native binary per platform. Higher integration risk for this milestone.
- ByteTrack: the algorithm class (greedy IoU association with motion prediction) was evaluated and adopted as a deterministic in-repo implementation (IoU + center-distance gating, constant-velocity prediction, occlusion hold windows, explicit ambiguity flags). Published ByteTrack implementations carry mixed licences and features (full Kalman/re-ID) we intentionally do not claim.

## Resource requirements and controls

- CPU-first: backend fallback chain tensorflow -> wasm -> cpu; GPU is optional and never required.
- Inference resolution default 224 px wide (DUMB_VISION_INPUT_WIDTH), area-scaled RGB24 frames streamed from FFmpeg; the whole video is never loaded into memory.
- Sampling: 1 fps for whole-source detection, 4 fps for clip tracking (DUMB_VISION_SAMPLE_FPS / DUMB_VISION_TRACK_FPS).
- Hard frame cap per pass (DUMB_VISION_MAX_FRAMES, default 1800), configurable confidence threshold, timeouts and cancellation on every subprocess.

## Honest capability limits

- MoveNet-Lightning is a single-pose model: the pose estimate is attached to the best-IoU detection box each frame. Frames where it cannot be attached keep detector-box quality (BOX_ONLY) with reduced confidence.
- No long-term re-identification is claimed. A person who leaves the hold window returns as a new subject id; crossing people raise an explicit ambiguity flag instead of silently switching.
