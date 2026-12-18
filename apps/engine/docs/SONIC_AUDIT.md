# dUMb Repository Audit — SONiC Integration (Phase 0, read-only)

Audit date: 2026-12-18. Scope: everything needed to integrate RADAR SONiC ENGINE into `stayAKTiV/dUMb`.
No source file was modified during the audit.

## 1. Repository state

- Repository: `stayAKTiV/dUMb` (fork of OpenCut), default branch `main` at `d6cad65`.
- `main` is a clean OpenCut rewrite skeleton: `apps/web` (TanStack Start/Vite), `apps/api` (Elysia on Cloudflare Workers, routes `/`, `/health`, `/echo` only), `apps/desktop` (gpui Rust). **There is no audio mastering code on `main`.**
- All product work lives on the `feature/*` / `vibe/*` branch stack:

| Branch | PR | What it contains |
| --- | --- | --- |
| `feature/intelligent-clipping-engine` | #1 (open) | `apps/engine` Node 22 service: FFmpeg ingestion, clip analysis, template tracking, render, jobs, JSON store, React Clip Studio |
| `feature/visual-intelligence-core` | #2 (open) | Human detection, pose, multi-person tracker, crop planning |
| `vibe/build02-1-character-lock` | #4 (merged to #2 base) | Character-locked crop planning, occlusion re-acquisition |
| `feature/podcast-audio-mastering` | #3 (open) | `src/audio.mjs`, `src/hardware.mjs`, audio APIs, Clip Studio mastering panel |
| `vibe/build04-multisource-clips` | #5 (open) | Multi-source ingestion, music-video profile, batch render, ZIP export |

This SONiC work is branched from `feature/podcast-audio-mastering` (PR #3) and targets it as its base, so the audio, clipping and OBS surfaces stay untouched.

## 2. Engine architecture (as of Build 03)

`apps/engine` — plain ESM Node ≥22.12, no framework, only `node:*` plus optional vision deps (`@vladmandic/human`). Single loopback HTTP server.

| File | Role |
| --- | --- |
| `src/cli.mjs` | starts `createEngineServer`, binds `127.0.0.1` |
| `src/server.mjs` (737 lines) | HTTP routing, job runners, upload streaming, CORS allowlist, range delivery |
| `src/store.mjs` | `JsonStore` — `state.json` under `~/.dumb/intelligent-clipping`, serialized write queue, atomic rename; `publicProject()` strips private paths |
| `src/core.mjs` | profiles, job-state transition table (`JOB_STATES`, `canTransition`), candidate/crop planners |
| `src/media.mjs` | `runProcess` (spawn + SIGKILL timeout + progress parsing from `-progress pipe:1`), `probeMedia`, `analyzeMedia`, `renderClip` |
| `src/audio.mjs` (252 lines) | Build 03 podcast mastering — see §3 |
| `src/hardware.mjs` | `AudioHardwareAdapter` seam for future capture hardware; null adapter only |
| `src/vision/*` | Build 02 detection/tracking runtime |

### Job model

- Jobs live in `state.jobs[]`; structure `{ id, kind, projectId, sourceId, status, progress, message, attemptPath, result, error, createdAt, updatedAt }`.
- `AUDIO_MASTER` jobs use states `AUDIO_QUEUED → ANALYSING_LOUDNESS → MASTERING → AUDIO_VALIDATING → EXPORTED`, with `FAILED`/`CANCELLED` terminal states.
- `INCOMPLETE_JOB_STATES` in `server.mjs` is used at startup to mark interrupted jobs `FAILED` and clean up `attemptPath`.
- `active` Map holds an `AbortController` per job; `POST /api/jobs/:jobId/cancel` aborts it.

## 3. Current mastering implementation — `runAudioMastering` (server.mjs:354-424)

Execution order for the existing podcast path:

1. `POST /api/sources/:sourceId/master-audio` validates config through `validateMasteringConfig` (clamps nothing; rejects out-of-range), picks `mono` when the primary stream is 1-channel, else `stereo`.
2. Job record created (`kind: AUDIO_MASTER`, `status: AUDIO_QUEUED`); a repeat while queued/running returns the existing job (dedupe, no queue).
3. `runAudioMastering(job, config)`:
   1. `store.findSource` → source + project.
   2. `setProgress(ANALYSING_LOUDNESS, 5)` → `detectAudioStreams(source.filePath)` (FFprobe, `-select_streams a`). No audio → `fail(422)`.
   3. Creates `attemptPath = exports/<outputId>/`, names `…-podcast-master-48k24-<id>.wav` and `…-podcast-distribution-192k-<id>.mp3`.
   4. `masterPodcastAudio({sourcePath, destinationPath, distributionPath, config, signal, onProgress})` in `src/audio.mjs`:
      - **First pass** `measureLoudness(source, {filterPrefix: voiceProcessingChain()})` — measures the *already voice-processed* signal with `loudnorm=…:print_format=json` on `-f null -`.
      - **Render** one FFmpeg pass with `-af` = `highpass=f=70,lowshelf=f=140:g=-2,equalizer=f=3000:t=q:w=1.4:g=1.5,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=220:makeup=2, loudnorm=I=…:TP=…:LRA=…:measured_I=…:measured_TP=…:measured_LRA=…:measured_thresh=…:offset=…:linear=true, alimiter=limit=<ceiling linear>:level=false:attack=5:release=80`.
      - WAV args `-ar 48000 -c:a pcm_s24le`; MP3 args `-ar 48000 -c:a libmp3lame -b:a 192k -id3v2_version 3`.
      - **Validation** per output: `probeAudioFile` (codec, sample rate, bit depth, channels, duration), full decode (`-f null -`), fresh `verifyLoudness` pass → must be within ±1 LU of target and ≤ ceiling +0.5 dB.
      - Guard: refuses `masterPath === source` or `mp3Path === source`.
   5. Export record pushed to `project.exports` (`kind: AUDIO_MASTER`, loudness input/master/distribution, metadata, `distributionFileName/FilePath`), source state → `EXPORTED`; job `result` written (`exportId`, `masterUrl`, `distributionUrl`, `integratedLufs`, `truePeakDbtp`, `loudnessRange`, `duration`) **before** terminal `EXPORTED` status.
   6. On error: discard attempt dir unless persisted, mark job/source `FAILED`.

Strengths: two-pass linear loudness is exact; validation re-measures the actual output; source is read-only; paths private.
Gaps vs the SONiC mandate: fixed voice preset (no parametric EQ, de-esser, multiband, stereo tools, restoration); no diagnosis report; no reference analysis; no multitrack; no profile taxonomy beyond stereo/mono; no A/B artefact; no per-stage engineering report.

## 4. FFmpeg integration facts

- `runProcess` (`media.mjs`) — `spawn`, `stdio ignore/pipe/pipe`, timeout SIGKILL, stderr tail 64 KB, optional progress parsing from `-progress pipe:1` (`out_time_us`) with `durationSeconds`.
- Available filters verified on the audit host (FFmpeg 5.1.9): `afftdn`, `arnndn`, `adeclick`, `adeclip`, `deesser`, `acompressor`, `alimiter`, `equalizer`, `highshelf`, `lowshelf`, `highpass`, `lowpass`, `acrossover`, `stereotools`, `extrastereo`, `ebur128`, `loudnorm`, `dynaudnorm`, `agate`, `compand`, `speechnorm`, `dialoguenhance`, `asoftclip`, `astats`, `aphasemeter`, `silencedetect`, `volumedetect`, `showspectrumpic`, `showwavespic`, `pan`, `asubboost`, `adecorrelate`, `sidechaincompress`, `acrusher`.
- `arnndn` (RNNoise) is compiled in but **no `.rnnn` model file ships** in the Debian ffmpeg package — RNNoise is unavailable until a model is vendored; `afftdn` is the working spectral denoiser.
- DeepFilterNet is a separate Rust/Python binary — not installed and not vendored; treated as optional external.

## 5. Storage architecture

- Root: `DUMB_ENGINE_DATA_DIR` or `~/.dumb/intelligent-clipping`.
- Layout: `projects/<projectId>/sources/<sourceId><ext>`, `posters/`, `exports/<outputId>/<file>`; `state.json` one level up.
- Uploads are streamed to disk and capped by `maxUploadBytes` (default 20 GB) — large files are already handled with streams, not buffers.
- `publicProject()` redacts `filePath`, `distributionFilePath`, `attemptPath`, `errorPath`.

## 6. Existing audio tests (`test/audio.test.mjs`, 8 tests) — baseline 8/8 pass with FFmpeg 5.1.9

- profiles/targets; config validation; stream detection (stereo + video-only); EBU R128 measurement; full synthetic mastering (WAV 48k/24, MP3, duration, hash-immutability of source); rejection of audio-less input; hardware adapter contract; API end-to-end (job lifecycle, export w/o private paths, downloads, 404s, silent-source failure, cancellation, restart recovery).
- Other suites: `core.test.mjs`, `pipeline.test.mjs`, `server.test.mjs`, `character-lock.test.mjs`, `vision.test.mjs`, `vision.integration.test.mjs` (guarded).

## 7. Existing job management and API surfaces to reuse

- `store.addJob / mutateJob / getJob / listJobs / findSource / mutateSource / mutateProject`.
- `setProgress`, `setJobState` with `canTransition` — new SONiC job states must be added to `JOB_STATES`/`transitions` and `INCOMPLETE_JOB_STATES`, or reuse existing audio states.
- Routes to leave untouched: `/api/jobs/:id`, `/api/jobs/:id/cancel`, `/api/sources/:id/*`, `/api/projects/:id/*`, `/api/exports/*`, `/api/audio-exports/:id/{master,distribution}`.

## 8. Known regressions / risks observed

- Build 02 vision integration test guard (`require.resolve('@vladmandic/human/package.json')`) silently skips — pre-existing, out of scope, untouched.
- `loudnorm` falls back to dynamic mode when source LRA > configured LRA; output is still re-measured.
- One mastering job per source (dedupe, no FIFO queue).
- `main` has none of this code — SONiC must ship on the Build 03 base and be rebased/merged along that stack.
- The web app (`apps/web/src/routes/editor.tsx`) speaks to the engine through `apps/web/src/lib/dumb-engine.ts` (`engineRequest`); any new UI must follow the same fetch pattern and mobile breakpoints.
- No remote deployment exists; the engine binds loopback only and the user has not authorized production changes.

## 9. What SONiC adds (reuse map)

| SONiC need | Existing building block | New module |
| --- | --- | --- |
| Ingestion / validation | `detectAudioStreams`, `probeMedia`, upload stream | `sonic/analyze.mjs: probeAudio` (richer facts) |
| Diagnosis | `measureLoudness` | `sonic/analyze.mjs: diagnoseAudio` |
| Profiles | `AUDIO_MASTERING_PROFILES` | `sonic/profiles.mjs` (extends, keeps old profiles) |
| DSP chain | `voiceProcessingChain` + `masteringFilterChain` | `sonic/chain.mjs` |
| Two-pass loudnorm + alimiter | identical approach reused | `sonic/chain.mjs: buildLoudnessTail` |
| Mastering run + validation | `masterPodcastAudio` pattern | `sonic/master.mjs: masterWithSonic` |
| Restoration | none | `sonic/restore.mjs` (Phase 3) |
| Multitrack | none | `sonic/mix.mjs` (Phase 4) |
| Specialist agents | none | `sonic/director.mjs` + `docs/sonic-agents/*` (Phase 5) |
| API | `createEngineServer` routes | additive `/api/sonic/*` (Phase 6) |
| Tests | `test/audio.test.mjs` conventions | `test/sonic.test.mjs` |

Old `audio.mjs` stays intact and callable — no duplicate mastering module replaces it.
