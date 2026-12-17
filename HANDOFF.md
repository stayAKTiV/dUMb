# HANDOFF — dUMb

## CURRENT STATE
- Last updated: 2026-12-17T16:05:00Z — Vibe Code (Build 04 session)
- Phase: build — Build 04 implementation complete, tests green, PR opened
- Uncommitted changes: none — all committed on `vibe/build04-multisource-clips`
- Branch: `vibe/build04-multisource-clips` (based on `origin/feature/visual-intelligence-core` @ 9147b02, the verified latest clipping implementation; PR #4 was merged into that branch, not main)

## VERIFIED FACTS
- `cd apps/engine && DUMB_VISION_INTEGRATION=1 node --test` → 57 tests, 0 failures (33 pre-existing + 24 new Build 04 tests), ffmpeg 8.x installed locally.
- `bun run build` and `bunx tsc --noEmit` in `apps/web` → clean; vitest 4/4.
- Engine e2e (`test/build04-e2e.test.mjs`) proves: chunked resumable upload (incl. offset-mismatch 409) → music-video analysis → candidate regeneration at second duration → manual tracking → 2-candidate batch render (9:16 + 1:1, `compact`) → archive job → archive download → structural+CRC verification → manifest.json extraction with provenance/identity/quality fields.
- PR chain: #1 (clipping engine, open, base main) → #2 (visual intelligence, open, base `feature/intelligent-clipping-engine`) → #4 (character lock, MERGED into `feature/visual-intelligence-core`). Build 04 PR targets `feature/visual-intelligence-core` to continue the chain.

## IN PROGRESS
- Nothing pending in code. CI run on the PR branch is the remaining external evidence.

## NOT VERIFIED / UNTESTED
- Google Drive ingestion end-to-end (needs real OAuth credentials: `DUMB_GDRIVE_CLIENT_ID`/`_SECRET`/`_REFRESH_TOKEN`). Implementation follows the official API; unit-tested with mocked fetch only. Marked unverified.
- Vimeo file download end-to-end (needs `DUMB_VIMEO_ACCESS_TOKEN`). Metadata-resolution logic is mocked-fetch-tested; real API call paths unverified.
- YouTube: metadata-only by design (no download); oEmbed path mocked in tests, unverified against live YouTube.
- UI is not screenshot-verified: no browser in the build sandbox. Verified via `vite build` + `tsc`; workflow logic mirrors the API-tested endpoints.

## KNOWN DEFECTS & PROPOSED FIXES
- None open. Fixed during this build: `runAnalysis` music path used an invalid job transition (DETECTING_SUBJECTS → ANALYSING) that crashed the engine — corrected to keep DETECTING_SUBJECTS during detection; ZIP local/central UTF-8 flag mismatch — corrected (unzip -t clean).

## DECISIONS & CONVENTIONS
- Zero new runtime dependencies: ZIP writer/verifier implemented on `node:zlib` in `src/zip.mjs`; vision stays on the pinned `@vladmandic/human` (Build 02 decision).
- YouTube never downloads media (platform terms); the adapter returns `UPLOAD_FALLBACK_REQUIRED` and the UI tells the operator to upload an authorized original. Metadata resolution is never reported as media retrieval.
- Provider credentials live in engine env vars only (`DUMB_VIMEO_ACCESS_TOKEN`, `DUMB_GDRIVE_*`); never in client code, logs, or API responses.
- Music-video candidates suppress windows overlapping > 50% of the shorter window; deliberate smaller overlap is allowed to preserve distinct moments.
- Remote-ingest jobs use terminal state `SOURCE_READY`; archive jobs use `PACKAGING` → `ARCHIVED` (both added to `JOB_STATES`/transitions; `PACKAGING` is in the incomplete-on-restart set).

## DO NOT TOUCH
- Podcast mastering engine (PR #3 branch) and OBS-related functionality.
- The pinned FFmpeg setup in `crates/media` and its notices (engine README restates the constraint).
- Build 02.1 character-lock behaviour in `src/vision/*` and `generateCropPlan` — Build 04 extends, never replaces, it.
- Existing PR branches #1/#2/#3 (other sessions' work).

## USER AWAITING / PENDING APPROVALS
- Google Drive / Vimeo credentials, if external verification of those adapters is wanted.

## NEXT STEPS (ordered)
1. Watch CI on the Build 04 PR (Bun CI installs FFmpeg and sets `DUMB_VISION_INTEGRATION=1`; `moon ci` must pass on ubuntu/macos/windows).
2. If Drive/Vimeo verification is requested, set the env credentials locally and run an authorized-source ingest; record the evidence here and in the PR.
3. For real multi-performer identity work, extend the Pexels vision integration fixture to assert primary-artist continuity across an occlusion.
