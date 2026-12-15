# dUMb Intelligent Clipping Engine

This package runs the local media-processing service for dUMb. It keeps source video and exports on the operator’s machine, uses the system FFmpeg tools, and stores project/job state in an atomically replaced JSON file. Heavy analysis, vision inference, and rendering run outside the web request handler.

## Requirements

- Node.js 22.12 or newer and npm.
- `ffmpeg` and `ffprobe` on `PATH`. The local build must support the required H.264 and AAC codecs for the integration tests and matching output codecs for renders.
- For automatic person detection, the pinned MoveNet model must be installed locally. Manual grayscale-template tracking remains available if the model is absent or unsuitable.

The engine does not bundle FFmpeg or call a hosted inference API. The repository’s existing FFmpeg manifest describes LGPL shared libraries, not the FFmpeg command-line tools. Install FFmpeg using a distribution appropriate to the operator’s platform and review its codecs and licence there.

## Install and run

From the repository root, install the engine’s locked dependencies and download the checksum-pinned model once:

```sh
cd apps/engine
npm ci
node src/vision/install-model.mjs
```

The MoveNet MultiPose Lightning v1 archive is about 8.8 MB; its extracted graph and weight shards are about 8.9 MB. The installer checks the pinned archive size and SHA-256, each extracted file, and the graph manifest. Weights are stored outside Git under `~/.dumb/models/movenet-multipose-lightning-v1`. Set `DUMB_ENGINE_MODELS_DIR` to change the model root; the installer appends the model ID to that directory. The worker reads only this verified local copy.

The model uses TensorFlow.js CPU (`@tensorflow-models/pose-detection@2.1.3`, `@tensorflow/tfjs@4.22.0`, and `@tensorflow/tfjs-backend-cpu@4.22.0`). Its inference runs in a worker thread, not on the HTTP event loop. The pure JavaScript CPU backend avoids native TensorFlow bindings and a GPU requirement, but is slower than an optional native backend.

Start the engine and web UI in separate terminals from the repository root:

```sh
moon run engine:dev
moon run web:dev
```

The service binds to `http://127.0.0.1:8788` and refuses non-loopback binds. Set `DUMB_ENGINE_PORT` to change the port, `DUMB_ENGINE_DATA_DIR` to select a data directory (default `~/.dumb/intelligent-clipping`), and `DUMB_ENGINE_MAX_UPLOAD_BYTES` to adjust the upload limit (default 20 GiB). The default browser origins are `http://localhost:5173`, `http://127.0.0.1:5173`, `http://localhost:8788`, and `http://127.0.0.1:8788`. Add exact HTTP(S) origins with `DUMB_ENGINE_ALLOWED_ORIGINS`; wildcard origins and paths are rejected.

## Processing workflow and API

The service exposes its JSON API under `/api`:

1. `POST /api/projects` with a project name and profile creates a persisted project. Supported profiles are `wildlife`, `comedy`, `animation`, `action`, `anime`, `boxing`, `biography`, `horror_tv`, `horror_film`, and `football`.
2. `POST /api/projects/:projectId/sources` streams the original bytes to a managed local file. Set `X-File-Name` to the original filename. FFprobe validates the actual media streams and returns metadata.
3. `POST /api/sources/:sourceId/analyze` queues the existing visual/audio-signal analysis and profile-weighted candidate generation. It samples one scaled grayscale frame per second, measures frame differences and sustained scene changes, and measures one-second mono RMS audio energy. These signals are not semantic event recognition.
4. `POST /api/candidates/:candidateId/detect` runs local human detection over the candidate. The optional `sampleFps` value is limited to 0.5–2. The service decodes scaled RGB frames, performs MoveNet inference in an isolated worker, associates detections across samples, and persists person tracks, observations, model metadata, and warnings on the candidate.
5. `POST /api/candidates/:candidateId/automatic-framing` accepts `{ "trackId": "person-1", "aspect": "9:16", "mode": "full_body_follow" }`. It uses that track’s timestamped observations and full-body envelope when available to save a crop path. The implemented modes are `full_body_follow` and `performer_follow` for `9:16`, `1:1`, and `16:9` outputs.
6. `POST /api/candidates/:candidateId/track` remains the manual fallback. It accepts a normalized `region` (`x`, `y`, `width`, `height` in source-frame coordinates), a `seedTime`, and an `aspect`. It runs real FFmpeg grayscale template matching at 2 fps. The automatic and manual tracking records are independent.
7. `PATCH /api/candidates/:candidateId` stores boundary changes, review status, and internal notes. Changing either boundary cancels in-flight detection/tracking/render work, clears stale tracking and crop data, and returns review to `PENDING`. Approve the current candidate before `POST /api/candidates/:candidateId/render` queues the existing FFmpeg render job.
8. Before an export is marked `EXPORTED`, FFprobe checks its streams, dimensions and duration, and FFmpeg fully decodes the file. Validated metadata is persisted with the export. `GET /api/exports` lists exports, and `GET /api/exports/:exportId/file` supports byte ranges.
9. `PATCH /api/projects/:projectId/rights` stores rights/provenance information. Technical detection, approval, and rendering never change publication-rights status. The engine does not publish clips.

The React Clip Studio calls these APIs. It provides detection controls, track selection, a bounding-box/landmark overlay, confidence and visibility readouts, full-body and performer-follow controls, and a synchronized moving-crop preview. Its manual target-marking and grayscale-template workflow remains available.

## Vision model and tracking behavior

MoveNet MultiPose Lightning v1 is the only automatic detector currently implemented. The model page and TensorFlow.js package source identify Apache-2.0 licensing. The checked-in manifest pins the Kaggle artifact URL, archive checksum and all extracted-file checksums. The model emits up to six human poses with 17 COCO body keypoints. Detection boxes and landmarks are stored in normalized source-frame coordinates. For incomplete poses, the crop planner falls back to detector bounds and lowers confidence.

Short-term association uses bounding-box overlap and spatial distance, with bounded motion prediction and a visible uncertainty warning when matches are ambiguous. A short missed sample can be marked lost and recovered within the configured gap. Track IDs are not identity recognition or re-identification; long occlusion, crossings, and re-entry can require operator review. Confidence values are model/heuristic scores, not calibrated probabilities. Low-confidence or lost observations hold the last reliable crop rather than making the camera chase them; warnings describe partial poses, uncertain identities, edge clipping, or crop-motion limits.

Detection is limited to 180 seconds or 240 sampled frames per request, with at most six poses per frame. The current implementation does not detect animals, illustrated characters, sports objects, or non-human subjects. It does not classify actions or identify people. Only full-body follow and performer follow are implemented automatic framing modes; the other proposed composition modes remain future work.

## Model and fixture licensing

The TensorFlow.js pose-detection source and the version-pinned MoveNet MultiPose Lightning v1 model page identify Apache-2.0 licensing. Sources are [TensorFlow.js pose-detection](https://github.com/tensorflow/tfjs-models/blob/master/pose-detection/src/movenet/README.md), [the MoveNet model page](https://www.kaggle.com/models/google/movenet), and [the model-card license page](https://github.com/tensorflow/tfhub.dev/blob/master/assets/docs/google/models/movenet/multipose/lightning/tfjs/1.md). The installer writes a local model-license notice beside downloaded weights. The application requires operators to keep weight files outside Git.

The mandatory real-inference test downloads the 43,252,983-byte Pixabay dance video 142030 to the operating system’s temporary directory and verifies SHA-256 `b5ee625e65c77c2cdf14a875f821f412a7248aac6037a0077d543eb15daabe33`. Its asset page names Matthias_Groeneveld and marks the video free for use under the [Pixabay Content License](https://pixabay.com/service/license-summary/). Pixabay permits free use and modification without required attribution, while noting that additional privacy, property, moral, or other rights may apply. The test footage is not committed or republished. Project and candidate rights status remains `UNKNOWN`; no performer release or publication permission is asserted.

## Tests and CI

Run the full engine suite with real prerequisites required, rather than silently skipped:

```sh
cd apps/engine
DUMB_REQUIRE_MEDIA_TOOLS=1 DUMB_REQUIRE_VISION_MODEL=1 DUMB_ENGINE_MODELS_DIR=/tmp/dumb-model-root npm test
```

Before this command, install the model into the configured model root with `node src/vision/install-model.mjs` and prepare the temporary fixture with `node src/vision/prepare-test-assets.mjs`. The suite includes the synthetic ingest/analyze/manual-track/review/render pipeline, server race and validation tests, tracking/framing unit tests, and real MoveNet inference through the HTTP API. The real-model test verifies multiple tracks, 17 normalized landmarks, all three automatic crop ratios, explicit approval, actual local FFmpeg rendering, audio presence, persisted export metadata, and exported MP4 byte-range delivery. It does not skip in CI because the workflow sets both mandatory-test flags and provisions FFmpeg, the model, and the pinned fixture on Ubuntu, macOS, and Windows.

The engine’s Node test runner is serialized to limit concurrent CPU and FFmpeg pressure. The project CI also runs Moon tasks, web TypeScript checking, web unit tests, and the production Vite build.

## Current limitations

- Model inference is CPU-only and can be slow on ordinary machines. The implementation samples frames rather than inferring every source frame, so motion between samples is not observed.
- MoveNet is a human pose model; animal, animation, ball, and other object tracking are not implemented.
- The tracker provides short-term spatial association, not durable person identity or re-identification. Crossings and long occlusions can be uncertain.
- Full-body framing uses detected pose envelopes only when enough body landmarks are confident; otherwise it uses the person bounding box and reports reduced coverage.
- Only full-body follow and performer follow are automatic modes. Group composition, two-subject composition, speaker focus, fixed composition, and automatic mode selection are not implemented.
- The local JSON store has no authentication, encryption at rest, multi-user locking, or shared-project synchronization. Use it on a trusted computer and back up its data directory.
- VFR boundary accuracy depends on FFmpeg timestamps. Proxy generation, multi-clip render queues, and automatic job resumption after a restart remain future work. Cancellation may leave partial files for cleanup.
- Export is a technical operation, not permission to publish. Unknown, restricted, fair-use-review, and fair-dealing-review sources remain human-review concerns.
