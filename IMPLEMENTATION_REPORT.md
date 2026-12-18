# dUMb Intelligent Clipping Engine — implementation report

**Delivery status:** Review-only pull request. The implementation is committed to `feature/intelligent-clipping-engine`. It has not been merged or deployed.

## Repository and delivery

- Repository: [stayAKTiV/dUMb](https://github.com/stayAKTiV/dUMb)
- Verified base: `main` at `d6cad65b254c2fd4fc622e9293b6d7f59c2ed9e5`
- Feature branch: `feature/intelligent-clipping-engine`
- Implementation commit tested locally and by CI: `efff3d732673b55dd9ad4cf7cbcfa3902244c918`
- Pull request: [#1 — feat: dUMb Intelligent Clipping Engine](https://github.com/stayAKTiV/dUMb/pull/1)
- CI run: [GitHub Actions run 48977995904](https://github.com/stayAKTiV/dUMb/actions/runs/48977995904)

This report is a follow-up documentation change. The implementation SHA above is the code head tested in the demo and CI; the PR branch advances by the report-only commit that adds this file.

## Architecture and dependencies

The processing engine is a local Node.js 22.12+ ES-module service. It binds to loopback, streams source uploads to disk, stores project and job state as an atomically replaced JSON document, and keeps source media and validated exports in separate managed paths. Its modules separate CLI startup, analysis and crop logic, media processing, HTTP APIs, and persistence. The React 19/Vite project home and Clip Studio use a typed client to create projects, upload media, analyze candidates, edit boundaries, select a target, record rights status, approve clips, and download validated exports.

The engine invokes system `ffprobe` and `ffmpeg` as child processes with argument arrays, not a shell. Frame analysis samples scaled grayscale images and measures frame differences and sustained scene changes. Audio analysis measures one-second RMS energy. The ten profile configurations weight those measured signals; they do not identify semantic events. Tracking is an operator-selected grayscale image template matched against decoded frames. Crop plans smooth timestamped positions and report confidence or resolution warnings.

No paid API, model weights, or new npm runtime dependencies were added. The engine uses Node built-ins and the repository’s existing web dependencies. The existing OpenCut MIT `LICENSE` and attribution were preserved. The repository’s existing FFmpeg 8.1.3 manifest is LGPL-2.1-or-later shared libraries only; it disables the FFmpeg programs and filters. The local runtime therefore requires separately installed system `ffmpeg` and `ffprobe`, whose licensing and codec support depend on the operator’s distribution.

## Files added and modified

**Added**

- `apps/engine/README.md` — runtime, API, setup, test, and limitation documentation.
- `apps/engine/moon.yml` and `apps/engine/package.json` — engine task definitions and package metadata.
- `apps/engine/src/cli.mjs`, `core.mjs`, `media.mjs`, `server.mjs`, and `store.mjs` — local service, scoring, media processing, API, and persistence.
- `apps/engine/test/core.test.mjs`, `pipeline.test.mjs`, and `server.test.mjs` — unit, media-pipeline, API, and recovery coverage.
- `apps/web/src/lib/dumb-engine.ts` — typed engine client and API contracts.
- `apps/web/src/styles/dumb.css` — production-workstation and responsive styling.
- `demo/dumb-clipping-e2e.png` and `demo/dumb-clipping-mobile.png` — workflow screenshots.
- `IMPLEMENTATION_REPORT.md` — this handover report.

**Modified**

- `README.md` — adds engine setup information while retaining the existing project documentation.
- `apps/web/src/routeTree.gen.ts` and `apps/web/src/routes/__root.tsx` — route integration and stylesheet inclusion.
- `apps/web/src/routes/index.tsx` — project creation, profile selection, and export overview.
- `apps/web/src/routes/editor.tsx` — ingestion, analysis, review, tracking, rights, and export workflow.

## Implemented and verified

- Ten configurable content profiles: wildlife, comedy, animation, action, anime, boxing, biography, horror TV, horror film, and football.
- Streaming media ingestion and FFprobe metadata validation. Audio is optional; accepted codecs depend on the locally installed FFmpeg build.
- Measured grayscale-frame difference, sustained scene-change, and one-second audio-energy signals. Candidate records include profile-weighted scores and signal contributions.
- Candidate review with editable boundaries, explicit approval, internal notes, and persisted rights/provenance fields.
- Operator-selected template tracking, crop plans for 9:16, 1:1, and 16:9, smoothing, and confidence/resolution warnings.
- Real MP4 rendering through FFmpeg. The engine probes metadata and fully decodes an output before recording it as exported.
- Local project/job persistence, project-scoped job listing, UI reconnection after reload, and recovery that marks interrupted jobs failed with a retry message.
- Loopback binding, exact-origin CORS allowlisting, safe media paths, byte-range delivery, and regression tests for crop-plan invalidation and job recovery.
- Responsive project home and Clip Studio. At a 390 px browser viewport, the workflow had no horizontal overflow.

## Implemented but only partly verified

The real-media pipeline passed locally with synthetic footage. The hosted Ubuntu, Windows, and macOS jobs did not execute that integration test because at least one required system executable (`ffmpeg` or `ffprobe`) was unavailable to the test’s prerequisite check on each runner. The other engine tests passed on all three platforms. Thus, hosted CI verifies the test suite and existing matrix jobs, but does not verify FFmpeg rendering across those operating systems.

The browser end-to-end demo uses a small synthetic source. It verifies the implemented workflow, not arbitrary codecs, long-duration media, or all production conditions. Input codec support depends on the local FFmpeg build. Variable-frame-rate media is probed and flagged, but exact boundary behavior depends on FFmpeg timestamps.

## Test commands and results

| Check | Result |
|---|---|
| `cd apps/engine && node --test` with local FFmpeg/FFprobe | 12/12 passed, including the real media pipeline and three output ratios |
| `cd apps/web && ./node_modules/.bin/tsc --noEmit` | Passed |
| `cd apps/web && ./node_modules/.bin/vitest run` | 4/4 passed |
| `cd apps/web && ./node_modules/.bin/vite build` | Client and SSR builds passed |
| `git diff --check` | Passed |
| Secret-pattern scan | No credentials found |
| Chromium end-to-end workflow | Passed; no browser errors |
| Chromium responsive check at 390 px | Passed; document width 390 px, preview width 362 px |
| Export FFprobe and full FFmpeg decode | Passed |

The Chromium workflow covered project creation, upload, metadata inspection, analysis, candidate review, boundary adjustment, target selection and tracking, 9:16 framing, approval, render, download, and reopening persisted job status. The engine suite also covers all three aspect-ratio outputs, persistence, CORS, media range handling, boundary invalidation, and restart recovery.

The manually dispatched [CI matrix run](https://github.com/stayAKTiV/dUMb/actions/runs/48977995904) used the tested implementation SHA and completed successfully on all platforms. Each platform reported 12 engine tests: 11 passed, 1 skipped, and 0 failed. The skipped test is the real FFmpeg media pipeline. Its test guard requires both `ffmpeg` and `ffprobe`; the guard skipped it on Ubuntu, Windows, and macOS. The test passed locally with both tools installed. This `workflow_dispatch` run is not shown as a pull-request status check; the PR status-check rollup was empty when inspected.

## Demonstration evidence

- Desktop workflow: [demo/dumb-clipping-e2e.png](demo/dumb-clipping-e2e.png)
- Mobile Clip Studio: [demo/dumb-clipping-mobile.png](demo/dumb-clipping-mobile.png)

The synthetic source was 8 seconds, 320×180, H.264/AAC. Analysis processed 8 grayscale samples and 8 one-second audio windows, found no sustained scene changes, and created one candidate. The operator marked a target and tracking produced 16 template keyframes at 2 fps with reported confidence of 1.0. The approved 9:16 export was H.264 at 1080×1920 and 24 fps, with AAC at 48 kHz mono. It was 7.958333 seconds and 165,205 bytes. FFprobe checks and a complete FFmpeg decode passed.

## Partial and unimplemented scope

The implementation does not include automatic subject detection, body or pose estimation, full-body tracking, multi-subject identity continuity, re-identification, animal or sports-object detectors, or semantic recognition of speech, laughter, applause, speakers, actions, or events. It does not claim virality. The template tracker follows one operator-selected grayscale patch and can drift under occlusion, rotation, scale changes, or repetitive visuals.

The requested nine specialized framing modes are not implemented as independent modes. The current crop planner follows a single selected template and creates fixed-size aspect-correct crops. Proxy generation, batch rendering of multiple approved clips, multi-ratio render queues, and robust automatic resumption after a process restart are also future work. The local JSON store has no authentication, encryption at rest, multi-user locking, or project synchronization. Cancellation may leave partial files for cleanup.

Rights and provenance are operator-supplied. Technical export does not establish permission to publish. Unknown, restricted, fair-use-review, and fair-dealing-review states remain human review concerns; the engine has no publishing feature.

No software defect was observed in the exercised synthetic workflow. The CI FFmpeg skip is a cross-platform verification gap, not a passing cross-platform render test.

## Local setup

1. Install Node.js 22.12 or newer and system `ffmpeg`/`ffprobe` on `PATH`.
2. From the repository root, start the engine with `moon run engine:dev` and the web app with `moon run web:dev` in separate terminals.
3. Open `http://localhost:5173`. The engine defaults to `http://127.0.0.1:8788`; its data directory defaults to `~/.dumb/intelligent-clipping`.
4. Create a project, choose a profile, upload a video, review the generated candidate, select and track a visible target, generate the crop plan, approve, and render.

The engine can also be started directly with `cd apps/engine && node src/cli.mjs`. Configuration options and API details are in [apps/engine/README.md](apps/engine/README.md).

## Recommended next engineering phase

First, install and verify `ffmpeg` and `ffprobe` in each CI matrix environment so the real ingestion, analysis, tracking, and render integration test runs on Ubuntu, Windows, and macOS instead of skipping. Then add a model-adapter boundary for body-aware and non-human subject detection. Select any model only after verifying licensing, distribution terms, package size, and CPU/runtime requirements, and test it on authorized human, animation, wildlife, and sports footage before claiming support.

---

# Build 02.1 — Primary Character Lock & Clipping Engine Finalization

**Delivery status:** dependent draft pull request against `feature/visual-intelligence-core`. Not merged, not deployed. Branch: `vibe/build02-1-character-lock`.

## IMPLEMENTED

- **Vision runtime works on machines without native TensorFlow.** `apps/engine/src/vision/runtime.mjs` now falls back from the default `@vladmandic/human` entry (which hard-requires `@tensorflow/tfjs-node`) to the package's pure-wasm node build, activates the wasm backend explicitly, and installs a scoped local-file fetch shim so bundled model weights load from disk instead of failing silently on Node's non-implemented `file://` fetch. Added `@tensorflow/tfjs-converter@4.22.0` (pure JS, no native bindings) to match the wasm build's requirements.
- **Occlusion re-acquisition (identity continuity).** `trackPerformerInWindow` previously lost the locked subject forever once the tracker dropped the id (occlusion longer than the hold window): the crop froze on the last held box until the clip ended. It now re-acquires the same performer by position/size continuity with the predicted body box, never jumps to a person appearing elsewhere in the scene, records `reacquisitions`, and emits explicit warnings for re-acquisition and for ambiguous re-acquisition candidates.
- **Character-locked crop planning.** `generateCropPlan` now adds: bounded velocity anticipation (the crop window leads the subject instead of trailing it), a full-body headroom bias in `full_body_fit` mode, a measurable per-keyframe subject-safe-area evaluation (`subjectInSafeArea`, 2% inset), containment restoration so smoothing lag can never let the tracked body clip the crop edges, and one aggregated operator warning naming the affected interval.
- **Frame-boundary robustness.** Detector boxes, tracker predictions and pose-keypoint envelopes are clamped to the normalized frame; real-footage integration previously crashed on `Fallback box must fit inside the normalized frame` with genuine CenterNet/MoveNet output.
- **Regression suite.** New `apps/engine/test/character-lock.test.mjs` covers QA scenarios A–E deterministically: single-performer follow with safe-area containment, dance-jitter step bounds, multi-person identity lock, long-occlusion re-acquisition with a decoy person, and edge-of-source movement with impossible-framing flags.
- **CI trigger fix.** `bun-ci.yml` now runs on pull requests to any branch (previously only `main`), so the Build 02.x PR chain receives real status checks, with FFmpeg installed and `DUMB_VISION_INTEGRATION=1` set on all three OS runners.
- **Test fixture compatibility.** The synthetic tracking fixture was rewritten for FFmpeg 7 (which rejects `drawbox` expressions evaluated at configure time) using a static box plus a moving crop window; the crowd integration fixture was replaced because Pexels removed the old video files.

## VERIFIED

- **Test guard defect fixed.** `vision.integration.test.mjs` no longer resolves `@vladmandic/human/package.json` (not exported → `ERR_PACKAGE_PATH_NOT_EXPORTED` → false "not installed" skip). It now resolves the main entry and probes the `Human` class or the wasm fallback build.
- **Real model inference executed.** CenterNet person detection + MoveNet-Lightning pose on licensed Pexels footage, wasm backend. Dancer clip (4540398): 1 subject at 0.746 mean confidence, 32/32 tracking keyframes with pose landmarks, mean tracking confidence 0.649. Crowd clip (1721294): 17 distinct tracked subjects in a multi-person scene.
- **Real 9:16 render executed and verified.** Portrait dancer source → 1080×1920 H.264/AAC MP4, 8.00 s, 4.46 MB, 200 video frames, FFprobe-verified, complete FFmpeg decode exit 0. Landscape crowd source → 1080×1920, 5.7 MB, validated.
- **Before/after frame comparison.** [demo/build-02-1/crowd-before-after-compare.jpg](demo/build-02-1/crowd-before-after-compare.jpg): at t=5 s the static centre crop lands on a bus while the character-locked crop follows the tracked pedestrian. [demo/build-02-1/dancer-reel-frame.jpg](demo/build-02-1/dancer-reel-frame.jpg): the rendered reel frames the performer head-to-toe.
- **Full engine suite:** 33 tests, 32 passed, 0 failed (1 skipped: the integration test without `DUMB_VISION_INTEGRATION=1`). **Integration suite with real footage:** passed end-to-end (detection → selection → tracking → crop plans → 9:16 render → decode → multi-person detection). **Web:** `tsc --noEmit` clean, vitest 4/4, production build succeeded.

## REMAINING

- **Model quality limits.** Detection/pose run at reduced input resolution (224 px) for CPU friendliness; small or distant subjects (e.g. the crowd scene, crop 144×256 px) produce low-confidence tracks and small crops. The safe-area check honestly flags 19/32 keyframes on the dancer clip because the performer fills the source frame and raised arms exceed it — a source limitation, not a tracking failure.
- **Cross-OS CI evidence.** CI installs FFmpeg and enables the integration test on all runners. The run for the branch head (`36eddf0`, run 49202454621) passed on ubuntu-latest, macos-latest and windows-latest with 33/33 engine tests including the real-model integration test; recorded under CI evidence below.
- **Runtime limitation.** This engine remains a local Node.js + FFmpeg processing service. It is not an iPhone-hosted or remotely accessible processing service; mobile/cloud execution is unimplemented and unverified.
- **Manual correction UX.** Manual subject selection exists (operator picks a detected person); frame-by-frame manual crop correction still operates through the existing manual template tracker, not per-frame adjustment.
- Rights/provenance gating is unchanged: UNKNOWN/RESTRICTED remain unpublishable, and human approval is still mandatory.

## CI evidence (Build 02.1)

[GitHub Actions run 49201855587](https://github.com/stayAKTiV/dUMb/actions/runs/49201855587) — commit `a8776d5`, pull request [#4](https://github.com/stayAKTiV/dUMb/pull/4):

- `ci (ubuntu-latest)`: pass — 33 tests, 33 passed, 0 failed, 0 skipped (includes `real model inference: detect, select, follow, plan and render a real performer`)
- `ci (macos-latest)`: pass — same result
- `ci (windows-latest)`: pass — same result

This closes the historical verification gap recorded in the Build 01 report: hosted CI now executes the real FFmpeg media pipeline and the real vision-model integration test on all three platforms instead of skipping it. An earlier run (49200865184) exposed a race in `runRender` where the terminal `EXPORTED` status was persisted before the job result; fixed in `a8776d5`.

[GitHub Actions run 49202454621](https://github.com/stayAKTiV/dUMb/actions/runs/49202454621) — branch head `36eddf0`, pull request [#4](https://github.com/stayAKTiV/dUMb/pull/4): all three jobs passed. The ubuntu-latest job reported 33 tests, 33 passed, 0 failed, 0 skipped, including `real model inference: detect, select, follow, plan and render a real performer` (verified in the run log).

---

# Build 03 Integration — Podcast Audio Mastering reconciled with Character Lock (Build 02.1)

**Delivery status:** merged reconciliation pushed to `feature/podcast-audio-mastering` (head of open pull request [#3](https://github.com/stayAKTiV/dUMb/pull/3), which targets `feature/visual-intelligence-core`). Nothing was merged into `main`; nothing was deployed.

## Branch state before reconciliation

- `feature/intelligent-clipping-engine` (Build 01) is fully contained in `feature/visual-intelligence-core` (Build 02): `git log origin/feature/visual-intelligence-core ^origin/feature/intelligent-clipping-engine` shows only Build 02 commits on top of it.
- Build 02.1 Character Lock arrived via merged pull request [#4](https://github.com/stayAKTiV/dUMb/pull/4) (`9147b02`).
- Build 03 (`feature/podcast-audio-mastering`) had forked from Build 02 at `448c6c0`, before Character Lock; pull request #3 was `CONFLICTING` against its base in `bun-ci.yml`, `core.mjs`, `server.mjs` and `pipeline.test.mjs`.

## Reconciliation

Merge of `9147b02` (Build 02.1 head) into `feature/podcast-audio-mastering`, resolved in `eb2cd17`:

- `.github/workflows/bun-ci.yml` — kept the Build 02.x pull-request trigger that runs on every PR regardless of base branch (supersedes the explicit branch list Build 03 added).
- `apps/engine/test/pipeline.test.mjs` — kept the Character Lock camera-panning fixture; verified working under FFmpeg 7.1.6 locally.
- `apps/engine/src/core.mjs` and `apps/engine/src/server.mjs` auto-merged cleanly: the Character Lock and audio mastering changes touch disjoint regions (job states and mastering endpoints).
- Follow-ups: `87dffc3` chains audio mastering into the full media pipeline test and exposes `masterUrl`/`distributionUrl` from `/api/exports`; `39813af` makes the main README describe dUMb.

## Verified locally (FFmpeg 7.1.6, Node 22.24, Ubuntu sandbox)

- Engine suite: **41/41 passed** with `DUMB_VISION_INTEGRATION=1` (was 33 tests pre-merge; +8 audio mastering tests). Includes real-model person detection/pose inference and the new full-chain test: ingest → analyze → track → crop → render all three aspects → master-audio with measured LUFS/dBTP verification → authenticated master/distribution downloads.
- Web: vitest 4/4, `tsc --noEmit` clean.
- Audio mastering targets confirmed by measurement in tests: stereo −16 LUFS, mono −19 LUFS, true peak −1.5 dBTP (±1 LU / +0.5 dB verification tolerances enforced before export).

## CI evidence

[GitHub Actions run 49448879404](https://github.com/stayAKTiV/dUMb/actions/runs/49448879404) — merge commit `eb2cd17`: ubuntu-latest and windows-latest passed before being superseded by the newer push (concurrency cancel). [GitHub Actions run 49449458830](https://github.com/stayAKTiV/dUMb/actions/runs/49449458830) — final head `39813af`: **all three jobs passed** (ubuntu-latest, windows-latest, macos-latest), including the real FFmpeg media pipeline and the real-model vision integration test (`DUMB_VISION_INTEGRATION=1`).

## Remaining risks (unchanged by this integration)

- The engine remains a local single-operator service: no authentication, no multi-user isolation, remote processing not deployed (documented in `apps/engine/docs/MOBILE_ARCHITECTURE.md`).
- `main` branch CI is red at `d6cad65` on windows-latest (`desktop:check` reports failure with no error in the captured cargo output; the identical desktop code passed windows-latest on Build 02.1 runs, and passed again on `eb2cd17` in run 49448879404 — evidence points to runner flakiness under concurrent cargo file-lock contention). Manual re-run via `workflow_dispatch` was refused for this session's GitHub App (HTTP 403).

---

# Blocker Remediation — audio race, partial-export cleanup, desktop CI (Build 03 integration branch)

**Delivery status:** commits `4b9c4c2` and `a55380b` on `feature/podcast-audio-mastering`. Nothing merged, nothing deployed.

## 1. Audio mastering state race (root cause and fix)

CI run [49450101178](https://github.com/stayAKTiV/dUMb/actions/runs/49450101178) failed at head `7880636` with `Cannot read properties of undefined (reading 'integratedLufs')`: `runAudioMastering` published the terminal `EXPORTED` status before persisting `job.result` — the same defect `a8776d5` had fixed for render jobs, absent from the Build 03 mastering path (written on the pre-lock fork). Fix in `4b9c4c2`: the completed result and timestamp are persisted first; only then is `EXPORTED` published. The ordering contract is now asserted deterministically in **both** the audio mastering API test and the full production-chain test by recording store mutations; the new regression test was verified to fail against the unfixed ordering.

## 2. Partial export cleanup

Render and mastering attempts now record their output directory on the job record (`attemptPath`, stripped from all public API payloads). On failure or cancellation, when no export record was persisted for the attempt, the attempt directory is deleted. Restart recovery repeats the check for interrupted and terminal jobs, keyed by export-record id, so completed exports are never deleted and files of other jobs are never touched (fresh UUID per attempt). Cleanup failures are swallowed so the original processing error is never masked. Regression tests: render-failure cleanup (pipeline test), near-silent mastering failure cleanup, restart cleanup of an orphaned attempt directory, completed-export preservation across restart, and public-payload non-exposure of `attemptPath`.

## 3. Desktop CI coverage

`moon ci` only runs affected projects, so `apps/desktop` tasks never executed on any feature-branch CI run — every previous "cross-platform green" claim excluded the desktop shell. `bun-ci.yml` now runs `moon run desktop:check` and `moon run desktop:build` explicitly on all three platforms for every run.

## 4. Windows desktop:check diagnosis (resolved)

Run [49453526480](https://github.com/stayAKTiV/dUMb/actions/runs/49453526480) — the first run where desktop tasks executed everywhere — produced decisive evidence:

- `desktop:check` **passed on Windows** (2m 20s) when executed sequentially, with zero cargo file-lock waits; on `main` at `d6cad65` it failed without any diagnostic output while running concurrently with `cargo build --release` on the shared target directory (14 file-lock contention events). The concurrent shared-target execution is the implicated mechanism; task serialization (`desktop:build` now depends on `desktop:check`) is the minimal correction supported by that evidence, applied in `a55380b`.
- Separately, `desktop:build` failed moon's outputs validation on Windows (`task_runner::missing_outputs`): the declared output `/target/release/opencut-desktop` does not exist on Windows, where cargo emits `opencut-desktop.exe`. Fixed with the glob output `/target/release/opencut-desktop*`.

After both fixes, run [49455974297](https://github.com/stayAKTiV/dUMb/actions/runs/49455974297) passed `ci (ubuntu-latest)` and — for the first time in repository history — `ci (windows-latest)` including both desktop tasks. `ci (macos-latest)` was cancelled by GitHub infrastructure before any step ran (queued ~15 minutes, zero steps logged); a re-run was refused for this session's GitHub App (`HTTP 403`). A follow-up run at `c71a3af` (49458711271) passed ubuntu and windows again; its macOS job was cancelled a second time with zero steps executed after exactly 15 minutes queued (03:54:13Z → 04:09:14Z), matching GitHub's behaviour of cancelling jobs that never receive a hosted macOS runner. macOS desktop check+build executed and passed in run 49453526480 at `4b9c4c2`; the `a55380b` moon.yml change (dependency ordering and a Windows-only output glob) is platform-neutral for macOS.
