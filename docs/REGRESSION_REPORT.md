# Regression Report

**Date:** 2026-12-18
**Status:** Tests NOT yet executed on integration branch

---

## Test Inventory

### Engine Tests (apps/engine/test/)

| Test File | Source PR | Coverage |
|-----------|-----------|----------|
| `core.test.mjs` | #1 | Project/job/store logic, state transitions |
| `pipeline.test.mjs` | #1, #3 | End-to-end clipping pipeline with FFmpeg |
| `server.test.mjs` | #1, #3 | API route tests, CORS, range requests |
| `vision.test.mjs` | #2 | Vision pipeline, tracker, crop planning |
| `vision.integration.test.mjs` | #2 | Real-footage vision integration (guarded) |
| `character-lock.test.mjs` | #4 | Character lock, occlusion recovery |
| `audio.test.mjs` | #3 | Audio stream detection, mastering, WAV/MP3 |
| `sources.test.mjs` | #5 | SSRF guards, resumable uploads, adapters |
| `music-candidates.test.mjs` | #5 | Music-video candidate generation |
| `zip.test.mjs` | #5 | ZIP creation, CRC32 verification |
| `build04-e2e.test.mjs` | #5 | Full multi-source → ZIP e2e |
| `sonic.test.mjs` | #6 | SONiC analysis, chain, profiles |
| `sonic-restore.test.mjs` | #6 | Audio restoration pipeline |
| `sonic-mix.test.mjs` | #6 | Multitrack mixing |
| `sonic-routes.test.mjs` | #6 | /api/sonic/* route tests |
| `sonic-longform.test.mjs` | #6 | Long-form audio processing |

### Web Tests (apps/web/)

| Test File | Coverage |
|-----------|----------|
| `src/lib/utils.test.ts` | Utility functions |

## Known Test Issues

### 1. Vision Integration Test Silent Skip (HIGH)

**File:** `apps/engine/test/vision.integration.test.mjs`
**Issue:** The test guard uses `require.resolve('@vladmandic/human/package.json')` which fails because the package's `exports` map forbids it. The test silently skips instead of running or failing.

**Impact:** Person detection, pose estimation, and multi-person tracking are NOT verified by automated tests.

**Required fix:** Repair the dependency loading mechanism. The test should fail (not skip) when `@vladmandic/human` is not properly installed.

### 2. Missing package-lock.json

PR #2 deleted `apps/engine/package-lock.json`. Dependencies are now unpinned, which can cause non-reproducible builds.

**Required fix:** Regenerate `package-lock.json` with `npm install` in `apps/engine/`.

### 3. CI Failures

| Branch | Latest Run | Status | Cause |
|--------|-----------|--------|-------|
| `main` | 50341991717 | ❌ failure | macOS runner capacity (job cancelled, not code issue) |
| `vibe/build04-multisource-clips` | 50122888007 | ❌ failure | Multiple CI runs failing (1/6 success rate) |
| `feature/podcast-audio-mastering` | 49461270054 | ✅ success | — |
| `feat/sonic-audio-engineering` | 50308766651 | ✅ success | — |

## Test Execution Status

- [ ] Engine unit tests — NOT RUN on integration branch
- [ ] Engine integration tests — NOT RUN on integration branch
- [ ] Web typecheck — NOT RUN on integration branch
- [ ] Web tests — NOT RUN on integration branch
- [ ] Web build — NOT RUN on integration branch
- [ ] CI workflow — NOT RUN on integration branch

**All test results from PR descriptions are NOT freshly verified.** Tests must be run on the integration branch before claiming any functionality works.
