# dUMb Intelligent Clipping Engine (local runtime)

This package is an isolated, loopback-only processing service for the dUMb clipping workflow. It keeps source media and render work on the operator’s machine instead of sending large files to the Cloudflare Worker. Project data and job state are stored as an atomically replaced JSON document; source, poster and validated export files are stored separately beneath the configured data directory.

The service uses the system `ffprobe` and `ffmpeg` executables as child processes (arguments are passed without a shell). It does not download media, send it to a paid API, publish clips, or bundle a second FFmpeg installation. Keep the repository’s existing FFmpeg setup and its notices unchanged. The existing pinned FFmpeg 8.1.3 build manifest describes LGPL-2.1-or-later shared libraries only, with FFmpeg programs and filters disabled; it is not an ffmpeg CLI. This runtime therefore requires a locally installed `ffmpeg` and `ffprobe` on `PATH`. The integration test checks the local binaries and skips only when they are absent.

## Requirements and supported media

- Node.js 22.12 or newer.
- `ffmpeg` and `ffprobe` installed and discoverable on `PATH`.
- Input must contain a decodable video stream with positive duration and dimensions. A filename extension or browser MIME type is not accepted as proof of format; FFprobe validates the uploaded content.
- Supported input codecs/containers depend on the locally installed FFmpeg build. MP4/H.264/AAC is the recommended baseline. Audio is optional; audio-less files are ingested and clearly reported.
- Output is MP4/H.264/AAC (AAC is included when the source has audio) at 1080×1920 (9:16), 1080×1080 (1:1), or 1920×1080 (16:9). Small crop regions may be upscaled; the crop planner emits resolution warnings.

## Podcast audio mastering (Build 03)

`POST /api/sources/:sourceId/master-audio` runs a real two-pass EBU R128 mastering chain over an imported source's audio with the system FFmpeg: FFprobe audio-stream detection, voice EQ and dynamics (70 Hz high-pass, boom shelf, presence bell, 2.5:1 compressor), loudness normalization, true-peak limiting, then a 48 kHz / 24-bit WAV master plus a 48 kHz 192 kbps MP3 distribution copy. Both outputs are re-probed, fully decoded and re-measured before the export record is written; a master is only exported when measured loudness is within ±1 LU of the target and true peak within +0.5 dB of the ceiling. The source file is opened read-only and is never modified.

Profiles: `stereo` → −16 LUFS, `mono` → −19 LUFS; true-peak ceiling −1.5 dBTP and loudness range 11 LU by default (`targetLufs`, `truePeakCeiling` and `loudnessRange` are configurable per request within documented bounds). The mono profile is selected automatically for single-channel sources. The full contract, processing details, the hardware adapter interface for future capture devices, and limitations are documented in `docs/AUDIO_MASTERING.md`. Audio mastering is post-production only; it is not a real-time microphone processor.

## Start the service

From the repository root:

```sh
moon run engine:dev
```

Or directly:

```sh
cd apps/engine
node src/cli.mjs
```

The default address is `http://127.0.0.1:8788`. The service refuses to bind to a non-loopback address. Set `DUMB_ENGINE_PORT` to change the port, `DUMB_ENGINE_DATA_DIR` to select a data directory (default `~/.dumb/intelligent-clipping`), and `DUMB_ENGINE_MAX_UPLOAD_BYTES` to adjust the upload limit (default 20 GiB). The API allows `http://localhost:5173` and `http://127.0.0.1:5173` by default. Add other exact HTTP(S) origins with the comma-separated `DUMB_ENGINE_ALLOWED_ORIGINS` environment variable; wildcard origins and URL paths are rejected.

Start the operator UI in a second terminal with `moon run web:dev`. It uses `http://127.0.0.1:8788` by default. Set `VITE_ENGINE_URL` in the web app environment if the local service uses another port.

## Processing workflow

The JSON API is served under `/api`:

1. `POST /api/projects` with `{ "name": "Wildlife review", "profile": "wildlife" }` creates a durable project. The supported configurable profiles are `wildlife`, `comedy`, `animation`, `action`, `anime`, `boxing`, `biography`, `horror_tv`, `horror_film`, and `football`.
2. `POST /api/projects/:projectId/sources` streams the raw request body to disk. Set `X-File-Name` to the original filename. The server creates a unique managed filename and obtains actual stream metadata using FFprobe.
3. `POST /api/sources/:sourceId/analyze` queues a persistent job. Poll `GET /api/jobs/:jobId`; `GET /api/projects/:projectId/jobs` lists saved jobs so the UI can reconnect after navigation or reload. Analysis decodes one scaled grayscale video sample per second, measures frame-to-frame visual difference and sustained scene changes, extracts mono audio and measures one-second RMS energy, then generates non-overlapping explainable candidates using the selected profile’s configurable signal weights.
4. `POST /api/candidates/:candidateId/track` with a normalized `region` (`x`, `y`, `width`, `height` in the source frame), a `seedTime` at the candidate start, and an `aspect` runs real FFmpeg frame decoding plus grayscale template matching at 2 fps. The result includes bounding boxes and match confidence. This is an operator-selected template tracker, not an automatic object detector, re-identification model, or pose estimator; it can drift on occlusion, large scale changes, rotation, or visually repetitive footage.
5. `PATCH /api/candidates/:candidateId` stores changed boundaries, review state and internal notes. Changing either boundary clears the previous tracking path and crop plan; track the selected subject again before rendering. The operator must explicitly approve before `POST /api/candidates/:candidateId/render` queues a render. Rendering requires a saved tracked crop plan for the requested ratio.
6. The render job exposes FFmpeg timestamp-based progress. Before the export is recorded as complete, FFprobe checks dimensions, duration and required audio; FFmpeg fully decodes the output to validate readability. `GET /api/exports` lists validated files and `/api/exports/:exportId/file` supports byte ranges.
7. `POST /api/sources/:sourceId/master-audio` queues a persistent `AUDIO_MASTER` job (states `AUDIO_QUEUED → ANALYSING_LOUDNESS → MASTERING → AUDIO_VALIDATING → EXPORTED`). Poll `GET /api/jobs/:jobId` for progress; cancel with `POST /api/jobs/:jobId/cancel`. When the job reaches `EXPORTED`, the project record contains an `AUDIO_MASTER` export with `masterUrl` and `distributionUrl` (`GET /api/audio-exports/:exportId/master` serves the WAV master, `/api/audio-exports/:exportId/distribution` the MP3 copy).
8. `PATCH /api/projects/:projectId/rights` stores rights status and provenance metadata. Rights do not become valid through analysis or rendering; unknown/restricted and fair-use/fair-dealing-review items remain explicit human-review concerns. The engine has no publishing feature.

## Music-video workflow (Build 04)

Create the project with `"profile": "music_video"` (optionally `"clipDuration": 15 | 30 | 45 | 60`). Additional API surface:

1. **Sources.** Direct upload streams as before; large files use resumable chunk sessions (`POST /api/projects/:id/upload-sessions`, `PATCH /api/upload-sessions/:id` with `x-upload-offset`, `GET` for the received offset, `POST …/complete`). Remote sources resolve through `POST /api/projects/:id/sources/remote` with `{ "provider": "youtube" | "vimeo" | "gdrive", "url": … }`. YouTube returns metadata plus an explicit `UPLOAD_FALLBACK_REQUIRED` status and never downloads media; Vimeo and Google Drive download the authorized original server-side when their credentials are configured (`DUMB_VIMEO_ACCESS_TOKEN`, `DUMB_GDRIVE_CLIENT_ID`/`DUMB_GDRIVE_CLIENT_SECRET`/`DUMB_GDRIVE_REFRESH_TOKEN`) and stream it through SSRF-validated, redirect-capped, size-limited requests. See `docs/SOURCE_ADAPTERS.md`.
2. **Analysis.** Analyzing a music-video project samples the usual visual/audio signals and runs people detection in one job. Candidates are generated by the music-video profile: artist visibility, performance intensity, close-ups, movement, audio energy, scene quality and continuity — measured signals only. Windows without the primary artist are penalized and warned; substantially repetitive windows are suppressed.
3. **Identity.** `PATCH /api/sources/:id/primary-artist` with `{ "subjectId": "P1" }` (or `null`) records the operator's primary artist when automatic identification is ambiguous. `POST /api/sources/:id/candidates/generate` with `{ "targetSeconds": 30 }` regenerates candidates for a configured duration.
4. **Rendering.** `POST /api/projects/:id/render-batch` with `{ "items": [{ "candidateId", "aspect" }], "quality": "high" | "balanced" | "compact" }` queues approved, tracked clips in batch. Single renders accept `quality` too. All three ratios (9:16, 1:1, 16:9) use the character-locked crop planner.
5. **Archive export.** `POST /api/projects/:id/export-archive` packages only validated exports into `dUMb-Music-Video-Clips/` (`vertical-9x16/`, `square-1x1/`, `landscape-16x9/`, `previews/`, `manifest.json`, `README.txt`), verifies the archive structure and CRC32 of every entry, and serves it from disk with byte-range support via `GET /api/archives/:archiveId/file`. The manifest records timestamps, provenance, character identity, scores and output metadata per clip. Failed or partially rendered clips are never packaged.

See `docs/MUSIC_VIDEO_ARCHITECTURE.md` for the full pipeline description and `docs/SOURCE_ADAPTERS.md` for the source-adapter contract.

Example command-line project creation and ingestion:

```sh
curl -sS -X POST http://127.0.0.1:8788/api/projects \
  -H 'content-type: application/json' \
  -d '{"name":"My source review","profile":"biography"}'

curl -sS -X POST 'http://127.0.0.1:8788/api/projects/PROJECT_UUID/sources' \
  -H 'content-type: video/mp4' -H 'x-file-name: source.mp4' \
  --data-binary @source.mp4
```

The project ID and source ID are the UUID values returned in the JSON responses. The source video is available for preview through the returned `mediaUrl`.

## Analysis limits and extension points

The first verified runtime deliberately does not claim semantic understanding. It identifies measurable frame differences, persistent scene transitions, audio energy, profile-weighted candidate scores, and an operator-marked visual template. It does **not** classify speech, laughter, applause, speakers, animals, action events, ball possession, character identity or virality. No computer-vision, speech or externally hosted model weights are installed or implicitly downloaded. Adapter interfaces can be added later after verifying model licenses, distribution terms, package size and CPU requirements.

The profile weights are configuration in `src/core.mjs`; they change how measurable signals are scored, not which events the engine claims to recognize. The crop planner generates fixed-size aspect-correct crops and smooths timestamped tracked positions with movement limits and confidence/resolution warnings. Current tracking provides one selected grayscale patch, not full-body pose-aware identity continuity or multi-subject group composition. Export is technically distinct from rights/publication permission.

## Tests

```sh
cd apps/engine
node --test
```

The unit tests cover profile weights, metadata constraints, boundary/scoring logic, state transitions (including the audio mastering states), crop geometry, confidence warnings and actual template matching. The audio suite (`test/audio.test.mjs`) covers stream detection, loudness measurement, synthetic mastering, WAV/MP3 rendering, output integrity, duration preservation, invalid input, cancellation, failed jobs and restart recovery against real FFmpeg runs. Build 04 adds `test/sources.test.mjs` (adapter URLs, SSRF guards, normalized records, upload-fallback semantics, streamed resumable downloads), `test/music-candidates.test.mjs` (music-video candidate selection, dedup, identity), `test/zip.test.mjs` (CRC32, archive verification, corruption detection) and `test/build04-e2e.test.mjs` (a real-FFmpeg end-to-end run: chunked resumable upload of a synthetic multi-scene music-video fixture, music-profile analysis, tracking, two-aspect batch render, archive packaging, archive verification and manifest extraction). The FFmpeg integration test generates synthetic moving-subject footage with a sine audio track, then exercises project creation, streaming ingestion, FFprobe, visual/audio analysis, candidate creation, tracking, three crop aspects, review, three real renders, output decoding/metadata validation, byte-range downloads and persistence after store reload. Its actual output dimensions are checked for all three ratios.

## Current limitations

- Project persistence is a local JSON store without user accounts, encryption-at-rest, multi-user locking or shared-project synchronization. Run only on a trusted local machine and back up the data directory.
- The allowed-origin list, loopback binding and unique managed paths reduce local exposure but are not a substitute for an authenticated multi-user service.
- The React project home and Clip Studio are connected to this API for local project creation, streaming upload, analysis, target marking, boundary edits, review, rights status and validated export download. Start the engine separately from the web app.
- Heavy work runs as local child processes. Cancellation is available by job ID. A failed, cancelled or restart-interrupted render or mastering attempt records its output directory on the job (`attemptPath`, never exposed through the API); when no export record was persisted for that attempt, the partial output directory is deleted — in-process on failure/cancellation and again during restart recovery. Completed exports are never deleted, and cleanup failures never mask the original processing error. Processing is not automatically resumed after a restart.
- Variable frame-rate media is probed and flagged; exact boundary behavior depends on FFmpeg’s decoder/timestamps. Proxy time mapping and alternate-output batch queueing are future work.
- Audio mastering is post-production only: a fixed podcast preset (no de-essing, noise reduction or multiband dynamics), one active job per source, no live capture (see `docs/AUDIO_MASTERING.md`).
