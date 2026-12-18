# dUMb — Master Project Audit

**Audit date:** 2026-12-18
**Auditor:** Vibe Code (Mistral AI)
**Repositories audited:** `stayAKTiV/dUMb` (primary), `stayAKTiV/RADARSite` (website integration)
**Product owner:** RADARCharts by REM
**Podcast identity:** dUMb / DuMb — RADARMusic podcast
**Primary host:** Caesar of REM
**Production timezone:** Africa/Lagos

---

## 1. Executive Summary

dUMb is a podcast production operating system built on a fork of the OpenCut video editor. The project has substantial engineering work distributed across six open/merged pull requests targeting a dependent branch chain rather than `main`. The `main` branch contains only a minimal CLI/studio MVP. The full engine implementation (clipping, visual intelligence, audio mastering, SONiC, multi-source ingestion) exists only on feature branches.

The branch dependency chain is:

```
main
  └── PR #1: feature/intelligent-clipping-engine (OPEN, CONFLICTING)
        └── PR #2: feature/visual-intelligence-core (OPEN, CONFLICTING)
              ├── PR #4: vibe/build02-1-character-lock (MERGED into PR #2 branch)
              ├── PR #3: feature/podcast-audio-mastering (OPEN, MERGEABLE)
              │     └── PR #6: feat/sonic-audio-engineering (OPEN, MERGEABLE)
              └── PR #5: vibe/build04-multisource-clips (DRAFT, MERGEABLE, parallel from PR #2)
```

**Critical finding:** PR #1 and PR #2 show `CONFLICTING` mergeability against their bases. PR #5 and PR #6 both modify shared engine files (`server.mjs`, `core.mjs`, `store.mjs`) and will conflict with each other if both target the same base.

---

## 2. Branch and Commit Inventory

### 2.1 Remote branches (top 50 by relevance)

| Branch | Commit | PR | Status |
|--------|--------|-----|--------|
| `main` | `37a7923` | — | Default. Contains clipping studio MVP only. |
| `feature/intelligent-clipping-engine` | `505af3b` | #1 | OPEN, CONFLICTING vs main |
| `feature/visual-intelligence-core` | `9147b02` | #2 | OPEN, CONFLICTING vs PR #1 |
| `vibe/build02-1-character-lock` | — | #4 | MERGED into PR #2 branch |
| `feature/podcast-audio-mastering` | `cc49c06` | #3 | OPEN, MERGEABLE vs PR #2 |
| `feat/sonic-audio-engineering` | `df8ce9a` | #6 | OPEN, MERGEABLE vs PR #3 |
| `vibe/build04-multisource-clips` | `2de9e2a` | #5 | DRAFT, MERGEABLE vs PR #2 |

### 2.2 Other branches (not associated with active PRs)

Many stale/experimental branches exist (`adaptive-thumbnail-2`, `backup/local-experiments`, `biome-to-eslint`, `canvas-rendering`, `codebase-overhaul`, `codebase-overhaul-v2`, `cursor/*`, `deploy`, `desktop`, `dev`, `domain-import*`, `frames`, `mazeincoding-patch-2`, `mezotv-patch-1`, `refactor-selection-commands`, `remove-comments`, `rewrite`, `ripple-editing`, `staging`, `temp`, `timeline-zoom`, `velvet-orbit`, etc.). These appear to be from the upstream OpenCut project or earlier experiments and are not part of the RADAR podcast roadmap.

### 2.3 Main branch recent commits

```
37a7923 feat(clipping): add local clipping studio MVP
d6cad65 ci: tell moon the default branch is main, not master
d200287 ci: add workflow_dispatch so the pipeline can be triggered manually
e2881b3 ci: install GPUI's Linux system libraries before desktop:build
61bdee3 fix(ci): stop hashing an untracked lockfile
30bd183 fix(ci): never deploy from CI
```

---

## 3. PR Dependency Graph

```
main (37a7923)
  │
  ├── PR #1: Intelligent Clipping Engine
  │     head: feature/intelligent-clipping-engine
  │     base: main
  │     status: OPEN, CONFLICTING
  │     +5176 −28, 36 files
  │     Adds: apps/engine/ (Node.js clipping engine), web UI, Python sidecar
  │
  │     └── PR #2: Visual Intelligence Core
  │           head: feature/visual-intelligence-core
  │           base: feature/intelligent-clipping-engine
  │           status: OPEN, CONFLICTING
  │           +1870 −16, 22 files
  │           Adds: person detection, pose estimation, multi-person tracking,
  │           character lock, full-body performer follow
  │
  │           ├── PR #4: Character Lock (MERGED into PR #2 branch)
  │           │     head: vibe/build02-1-character-lock
  │           │     +480 −38, 15 files
  │           │
  │           ├── PR #3: Podcast Audio Mastering (Build 03)
  │           │     head: feature/podcast-audio-mastering
  │           │     base: feature/visual-intelligence-core
  │           │     status: OPEN, MERGEABLE
  │           │     +1278 −88, 20 files
  │           │     Adds: FFmpeg audio mastering, EBU R128 loudness,
  │           │     WAV/MP3 export, hardware adapter interface
  │           │
  │           │     └── PR #6: RADAR SONiC Engine
  │           │           head: feat/sonic-audio-engineering
  │           │           base: feature/podcast-audio-mastering
  │           │           status: OPEN, MERGEABLE
  │           │           +2243 −0, 21 files
  │           │           Adds: sonic/ module (profiles, analyze, chain, master,
  │           │           restore, mix, director, routes), 8 delivery profiles
  │           │
  │           └── PR #5: Multi-source AI Music Video Clipping (Build 04, DRAFT)
  │                 head: vibe/build04-multisource-clips
  │                 base: feature/visual-intelligence-core
  │                 status: DRAFT, MERGEABLE
  │                 +2937 −29, 21 files
  │                 Adds: multi-source ingestion (YouTube/Vimeo/Drive),
  │                 resumable uploads, music-video analysis, batch render,
  │                 ZIP export with CRC verification
  │                 ⚠ PARALLEL to PR #3/#6 chain — both modify shared engine files
```

### Conflict analysis

- **PR #1 → main:** CONFLICTING. The `main` branch has diverged (clipping studio MVP was committed directly to main).
- **PR #2 → PR #1:** CONFLICTING. Shared files (`core.mjs`, `server.mjs`, `dumb-engine.ts`, `editor.tsx`) have overlapping changes.
- **PR #5 vs PR #3/#6:** Both modify `apps/engine/src/server.mjs`, `core.mjs`, `store.mjs`. PR #5 branches from PR #2 directly; PR #3 also branches from PR #2. Merging both will require deliberate conflict resolution.

---

## 4. Implemented Features

### 4.1 Feature Classification Matrix

| # | Feature | PR | Classification | Evidence |
|---|---------|-----|----------------|----------|
| 1 | Intelligent Clipping Engine (FFmpeg-based) | #1 | IMPLEMENTED_BUT_UNVERIFIED | 12/12 tests passed per PR description; CI skipped real FFmpeg tests on hosted runners |
| 2 | Source ingestion (upload, preview) | #1 | IMPLEMENTED_BUT_UNVERIFIED | Described in PR #1; loopback-only server |
| 3 | Clip candidates + review decisions | #1 | IMPLEMENTED_BUT_UNVERIFIED | Described in PR #1 |
| 4 | Manual template tracking | #1 | IMPLEMENTED_BUT_UNVERIFIED | Described in PR #1 |
| 5 | 9:16 / 1:1 / 16:9 rendering | #1 | IMPLEMENTED_BUT_UNVERIFIED | FFmpeg pipeline described; CI skipped real render tests |
| 6 | Person detection (CenterNet) | #2 | IMPLEMENTED_BUT_UNVERIFIED | `@vladmandic/human` pinned; integration test guard broken (see Known Bugs) |
| 7 | Full-body pose estimation (MoveNet) | #2 | IMPLEMENTED_BUT_UNVERIFIED | 17-keypoint pose; integration test silently skipped |
| 8 | Multi-person tracking | #2 | IMPLEMENTED_BUT_UNVERIFIED | In-repo tracker with IoU + constant-velocity |
| 9 | Character lock / primary artist selection | #4 | IMPLEMENTED_BUT_UNVERIFIED | Merged into PR #2 branch |
| 10 | Occlusion recovery | #2 | IMPLEMENTED_BUT_UNVERIFIED | Track hold during occlusion |
| 11 | Crop planning (full-body fit) | #2 | IMPLEMENTED_BUT_UNVERIFIED | Smoothing, movement limits |
| 12 | Podcast audio mastering (Build 03) | #3 | IMPLEMENTED_BUT_UNVERIFIED | 35/36 tests passed locally per PR; CI passed |
| 13 | EBU R128 loudness normalization | #3 | IMPLEMENTED_BUT_UNVERIFIED | Two-pass loudnorm; stereo −16 LUFS, mono −19 LUFS |
| 14 | True-peak limiting (−1.5 dBTP) | #3 | IMPLEMENTED_BUT_UNVERIFIED | alimiter filter |
| 15 | WAV 48kHz/24-bit + MP3 192kbps export | #3 | IMPLEMENTED_BUT_UNVERIFIED | Verified in PR description |
| 16 | Hardware adapter interface | #3 | IMPLEMENTED_BUT_UNVERIFIED | Abstract interface only; no concrete adapter |
| 17 | SONiC audio engineering engine | #6 | IMPLEMENTED_BUT_UNVERIFIED | CI passed; 8 delivery profiles; analyze/restore/mix/master |
| 18 | SONiC diagnostic analysis | #6 | IMPLEMENTED_BUT_UNVERIFIED | EBU R128, true peak, astats, 4-band energy |
| 19 | SONiC adaptive chain builder | #6 | IMPLEMENTED_BUT_UNVERIFIED | Stage-based chain with reasons |
| 20 | SONiC restoration (declick, denoise, hum) | #6 | IMPLEMENTED_BUT_UNVERIFIED | afftdn, notch filters, declip |
| 21 | SONiC multitrack mixing | #6 | IMPLEMENTED_BUT_UNVERIFIED | 1–32 tracks, gain/pan, amix |
| 22 | SONiC director (AI agent orchestration) | #6 | IMPLEMENTED_BUT_UNVERIFIED | Rule-based director, not LLM-based |
| 23 | Multi-source ingestion (YouTube/Vimeo/Drive) | #5 | PARTIALLY_IMPLEMENTED | YouTube: metadata only (download blocked by ToS). Vimeo/Drive: mocked, not verified with real credentials |
| 24 | Resumable chunked uploads | #5 | IMPLEMENTED_BUT_UNVERIFIED | 57/57 tests passed per PR; CI failing (see below) |
| 25 | Music-video analysis profile | #5 | IMPLEMENTED_BUT_UNVERIFIED | Artist visibility, performance intensity scoring |
| 26 | Batch render (3 aspects) | #5 | IMPLEMENTED_BUT_UNVERIFIED | Quality presets: high/balanced/compact |
| 27 | ZIP export with CRC verification | #5 | IMPLEMENTED_BUT_UNVERIFIED | Dependency-free ZIP writer + verifier |
| 28 | Asset manifest / provenance | #1, #5 | IMPLEMENTED_BUT_UNVERIFIED | Rights/provenance fields; ZIP manifest.json |
| 29 | Python clipping sidecar (OpenCut) | main | IMPLEMENTED_BUT_UNVERIFIED | FastAPI service on `main`; face-landmarker model |
| 30 | Web Clip Studio UI | #1 | IMPLEMENTED_BUT_UNVERIFIED | React routes: `/editor`, `/music-video` |
| 31 | Desktop GPUI shell | main | PARTIALLY_IMPLEMENTED | Foundational primitives only; not podcast-specific |
| 32 | Cloudflare API (Elysia) | main | PARTIALLY_IMPLEMENTED | Only `/`, `/health`, `/echo` routes |

### 4.2 RADARSite Podcast Components

| # | Component | Classification | Notes |
|---|-----------|----------------|-------|
| 33 | `DimbPodcast.tsx` | PARTIALLY_IMPLEMENTED | Hardcoded live/archive URLs; no server-side session contract; transcript is placeholder |
| 34 | `RadarIpodPlayer.tsx` | IMPLEMENTED_BUT_UNVERIFIED | Reusable player; works with YouTube embeds and playlists |
| 35 | `/radarmusic/podcast` page | IMPLEMENTED_BUT_UNVERIFIED | Renders DimbPodcast component |
| 36 | Live/OFF AIR states | MOCKED | Hardcoded empty strings for live URLs; no real session integration |
| 37 | Archive playback | IMPLEMENTED_BUT_UNVERIFIED | YouTube playlist embed hardcoded |

---

## 5. Partially Implemented Features

| # | Feature | What's Missing |
|---|---------|----------------|
| 1 | Podcast Session Manager | Not started. No shared episode model, no session states, no participant management. |
| 2 | OBS Live Production Engine | Not started. No WebSocket integration, no scene provisioning, no live director. |
| 3 | SONiC KEYNOTE | Not started. No adaptive keyboard accompaniment generation. |
| 4 | Twitter/X Spaces Bridge | Not started. |
| 5 | RADAR Programming Intelligence | Not started. No weekly campaign scheduler, no trend intelligence. |
| 6 | Podcast Distribution Engine | Not started. No RSS service, no platform adapters. |
| 7 | Self-hosted RSS service | Not started. No Castopod evaluation, no feed management. |
| 8 | Social Publishing Scheduler | Not started. |
| 9 | Analytics and Performance Intelligence | Not started. |
| 10 | Speech-to-text / diarisation | Not started. No pyannote or whisper integration. |
| 11 | Podcast-specific clipping intelligence | Not started. Existing engine is motion/audio-energy based, not speech-aware. |
| 12 | RADARSite live station integration | Partially started. Component exists but uses hardcoded values, not a server contract. |
| 13 | Mobile control API | Not started. Existing API is loopback-only with no auth. |
| 14 | Persistent job orchestration | Partially implemented. Engine has job states but no cross-engine orchestration. |
| 15 | Anchor Voice Production Profile | Not started. Awaiting ZIP attachment from product owner. |

---

## 6. Missing Features (Not Started)

All items in Sections 4–14 of the product specification (PART E through PART U) are **NOT_IMPLEMENTED** except where noted above. Specifically:

- Podcast Session Manager with canonical episode identity
- OBS WebSocket integration and live director
- SONiC KEYNOTE adaptive music generation
- Twitter/X Spaces bridge
- Speech-to-text, diarisation, speaker identification
- Laughter/expressive event detection
- Topic segmentation and hook analysis
- Editorial clipping scoring (FLAGSHIP/TREND/DISCOVERY/COMMENTITY/TEASER)
- Self-hosted RSS (Castopod or custom)
- Spotify/Apple Podcasts/YouTube/Patreon/TikTok/Instagram distribution
- Publishing scheduler with idempotency
- Analytics collection
- RADARSite server-side session contract
- Authentication and authorization
- Secure credential management
- Mobile-first control dashboard

---

## 7. Mocked Integrations

| # | Integration | Status | Notes |
|---|-------------|--------|-------|
| 1 | Google Drive ingestion | MOCKED | Unit tests use mocked fetch; no real credentials (`DUMB_GDRIVE_*`) |
| 2 | Vimeo ingestion | MOCKED | Unit tests use mocked fetch; no real access token (`DUMB_VIMEO_ACCESS_TOKEN`) |
| 3 | YouTube original file download | BLOCKED_BY_AUTHORIZATION | Platform ToS prohibits; PR #5 returns `UPLOAD_FALLBACK_REQUIRED` |
| 4 | RADARSite live video URLs | MOCKED | Hardcoded empty strings; no real OBS/RTMP endpoint |
| 5 | RADARSite live audio URL | MOCKED | Hardcoded empty string |
| 6 | Spotify show URL | MOCKED | Hardcoded empty string; `spotifyEmbedUrl()` handles format but no real show configured |
| 7 | Transcript | MOCKED | Placeholder text in DimbPodcast.tsx |
| 8 | Guest profiles | MOCKED | "Not yet booked" placeholder |

---

## 8. Known Bugs

| # | Bug | Severity | Location | Description |
|---|-----|----------|----------|-------------|
| 1 | Vision integration test silently skips | HIGH | `apps/engine/test/vision.integration.test.mjs` (PR #2) | `require.resolve('@vladmandic/human/package.json')` fails because the pinned package's `exports` map forbids it. Test guard silently skips instead of running. |
| 2 | PR #1 conflicting with main | HIGH | PR #1 | `main` has diverged; merging will require manual conflict resolution. |
| 3 | PR #2 conflicting with PR #1 | HIGH | PR #2 | Shared engine files have overlapping changes. |
| 4 | PR #5 CI failing | MEDIUM | PR #5 | 5 of 6 CI runs failed (only 1 succeeded). Build 04 branch has unstable CI. |
| 5 | `main` CI failing | MEDIUM | `main` branch | Latest run on `main` (clipping studio MVP) failed after 15m2s. |
| 6 | MP3 encoder delay | LOW | PR #3 | Can shift measured duration by tens of ms; validation tolerance accounts for this. |
| 7 | `loudnorm` dynamic fallback | LOW | PR #3 | Falls back to dynamic mode when source LRA exceeds configured range. |
| 8 | One active mastering job per source | LOW | PR #3 | Repeat requests deduplicate rather than queue. |
| 9 | Native tfjs-node backend undeclared | MEDIUM | PR #2 | `@tensorflow/tfjs-node` is not in `package.json`; enabling the integration test properly requires adding it. |
| 10 | Hardcoded live URLs in RADARSite | HIGH | `DimbPodcast.tsx` | `LIVE_VIDEO_URLS`, `LIVE_AUDIO_URL` are empty hardcoded constants, not server-driven. |

---

## 9. Technical Debt

| # | Debt | Location | Impact |
|--|------|----------|--------|
| 1 | Forked OpenCut codebase | entire repo | README still references OpenCut branding, Discord, sponsors. Not rebranded for RADAR. |
| 2 | Branch chain instead of main | all PRs | 6 PRs stacked in dependency chain; none merged to main. Review and merge complexity. |
| 3 | Conflicting PRs | PR #1, #2 | Cannot be merged cleanly; requires rebase or manual resolution. |
| 4 | Parallel PR #5 and PR #3/#6 | shared engine files | Both modify `server.mjs`, `core.mjs`, `store.mjs`; will conflict. |
| 5 | No authentication | `apps/api/`, engine server | Loopback-only but no auth mechanism for future remote deployment. |
| 6 | No persistent database | engine `store.mjs` | File-based JSON store; no PostgreSQL/SQLite for production scale. |
| 7 | No job queue | engine | In-memory job map; not distributed or durable. |
| 8 | Hardcoded URLs in RADARSite | `DimbPodcast.tsx` | Live/archive sources not configurable without code change. |
| 9 | Test guard anti-pattern | `vision.integration.test.mjs` | Silent skip masks real test failures. |
| 10 | CI instability | PR #5, main | Multiple failing runs indicate flaky tests or environment issues. |
| 11 | No API versioning | all APIs | Routes under `/api/` with no version prefix. |
| 12 | Mixed language stack | repo | TypeScript (web), JavaScript (engine), Python (sidecar), Rust (desktop). No unified build orchestration for podcast features. |

---

## 10. Existing API Contracts

### 10.1 Cloudflare API (`apps/api/src/index.ts`)

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/` | Status check |
| GET | `/health` | Health check with timestamp |
| POST | `/echo` | Echo body |

### 10.2 Engine API (PR #1 — `apps/engine/src/server.mjs`)

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/api/projects` | Create clipping project |
| GET | `/api/projects` | List projects |
| GET | `/api/projects/:id` | Get project |
| POST | `/api/projects/:id/sources` | Add source (upload) |
| GET | `/api/sources/:id` | Get source |
| POST | `/api/sources/:id/analyze` | Analyze source for clips |
| GET | `/api/projects/:id/candidates` | List clip candidates |
| POST | `/api/candidates/:id/review` | Review candidate |
| POST | `/api/candidates/:id/track` | Track subject |
| POST | `/api/candidates/:id/render` | Render clip |
| GET | `/api/jobs/:id` | Get job status |
| GET | `/api/exports/:id/download` | Download export |

### 10.3 Engine API Additions (PR #2 — Visual Intelligence)

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/api/sources/:id/detect` | Detect people in source |

### 10.4 Engine API Additions (PR #3 — Audio Mastering)

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/api/sources/:sourceId/master-audio` | Master audio track |
| GET | `/api/audio-exports/:exportId/master` | Get master WAV |
| GET | `/api/audio-exports/:exportId/distribution` | Get distribution MP3 |

### 10.5 Engine API Additions (PR #5 — Multi-source)

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/api/sources/youtube/metadata` | Resolve YouTube metadata |
| POST | `/api/sources/vimeo/:id` | Ingest Vimeo source |
| POST | `/api/sources/gdrive/:id` | Ingest Google Drive source |
| POST | `/api/sources/:id/primary-artist` | Set primary artist |
| PATCH | `/api/sources/:id/primary-artist` | Update primary artist |
| POST | `/api/projects/:id/render-batch` | Batch render all aspects |
| POST | `/api/projects/:id/export-zip` | Create ZIP archive |
| GET | `/api/exports/:id/archive` | Download ZIP archive |

### 10.6 Engine API Additions (PR #6 — SONiC)

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/api/sonic/profiles` | List delivery profiles |
| POST | `/api/sonic/sources/upload` | Upload audio source |
| POST | `/api/sonic/analyze` | Diagnostic analysis |
| POST | `/api/sonic/master` | Master with SONiC chain |
| POST | `/api/sonic/restore` | Restore audio |
| POST | `/api/sonic/mix` | Mix multiple tracks |

### 10.7 Python Clipping Sidecar (`services/clipping/app.py`)

| Method | Route | Description |
|--------|-------|-------------|
| (FastAPI routes) | `/api/clipping/*` | Local clipping with MediaPipe face landmarker |

---

## 11. Current Storage Architecture

### 11.1 Engine Storage (`apps/engine/src/store.mjs`)

- **Type:** File-based JSON store on local filesystem
- **Location:** Configurable temp directory (default: OS temp + `opencut-clipping` or engine data dir)
- **Data model:** Projects, sources, candidates, jobs, exports stored as JSON files
- **Persistence:** Survives engine restart (jobs recovered as failed on restart)
- **Limitations:** No concurrent access control, no query engine, no migration path

### 11.2 Python Sidecar Storage (`services/clipping/app.py`)

- **Type:** In-memory job dictionary + temp files
- **Location:** `OPENCUT_CLIPPING_TMP` env var or system temp
- **Model cache:** `XDG_CACHE_HOME/opencut/models/`
- **TTL:** Jobs expire after 2 hours
- **Limitations:** In-memory only; no persistence across restarts

### 11.3 RADARSite Storage

- **Database:** PostgreSQL (via Cloudflare D1 or direct, see `migrations/`)
- **Storage:** Cloudflare R2 for assets
- **Podcast data:** Hardcoded in component; no database tables for episodes/sessions

---

## 12. Current Job Model

### 12.1 Engine Job States

```
QUEUED → ANALYSING → ANALYSED → REVIEWING → APPROVED → RENDERING → EXPORTED
                                    ↓
                              FAILED (with retry message on restart recovery)
```

Audio-specific states (PR #3/#6):
```
AUDIO_QUEUED → ANALYSING_LOUDNESS → MASTERING → AUDIO_VALIDATING → EXPORTED
```

### 12.2 Job Persistence

- Jobs stored in `store.mjs` JSON files
- In-progress jobs marked `FAILED` on engine restart with retry message
- No distributed job queue (no Bull, RabbitMQ, etc.)
- No job scheduling or cron capability

### 12.3 Missing Job Capabilities

- Cross-engine orchestration (clipping + SONiC + KEYNOTE in one pipeline)
- Priority queues
- Retry with backoff
- Dead letter queue
- Job dependencies (e.g., "mix after restore after master")
- Scheduled jobs (weekly campaign runs)

---

## 13. Existing Tests and Test Results

### 13.1 Test Inventory by PR

| PR | Test Files | Total Tests | Status (per PR description) |
|----|------------|-------------|------------------------------|
| #1 | 5 test files | 12 | 12/12 passed locally; CI skipped FFmpeg tests |
| #2 | 4 test files | ~23 | Unit passed; integration silently skipped |
| #3 | 2 new test files | 35 passed, 1 skipped | Passed locally and CI |
| #5 | 5 new test files | 57 total | 57/57 passed locally; CI mostly failing |
| #6 | 5 test files | Not stated | CI passed |
| main | `services/clipping/tests/test_app.py` | Unknown | Not run in this audit |

### 13.2 CI Run History (last 10 runs)

| Branch | Status | Duration | Date |
|--------|--------|----------|------|
| `main` | ❌ failure | 15m2s | 2026-12-18 16:47 |
| `feat/sonic-audio-engineering` | ✅ success | 21m7s | 2026-12-18 13:50 |
| `vibe/build04-multisource-clips` | ❌ failure | 15m2s | 2026-12-17 18:11 |
| `vibe/build04-multisource-clips` | ✅ success | 7m1s | 2026-12-17 18:03 |
| `vibe/build04-multisource-clips` | ❌ failure | 15m3s | 2026-12-17 17:11 |
| `vibe/build04-multisource-clips` | ❌ failure | 15m2s | 2026-12-17 16:54 |
| `vibe/build04-multisource-clips` | ❌ failure | 15m5s | 2026-12-17 16:37 |
| `vibe/build04-multisource-clips` | ❌ failure | 15m2s | 2026-12-17 16:17 |
| `feature/podcast-audio-mastering` | ✅ success | 15m13s | 2026-12-15 04:13 |
| `feature/podcast-audio-mastering` | ❌ failure | 15m3s | 2026-12-15 03:54 |

**CI reliability: 3/10 success rate.** PR #5 branch has 1/6 success rate.

### 13.3 Tests NOT Run in This Audit

Per the audit instructions, PR-reported test results are **not freshly verified** unless rerun. No tests were executed during this audit. All test results above are as reported in PR descriptions and CI history.

---

## 14. External Dependencies

### 14.1 Runtime Dependencies

| Dependency | Version | License | Purpose | PR |
|------------|---------|---------|---------|-----|
| `ffmpeg` / `ffprobe` | system | LGPL/GPL | Media processing | #1, #3, #5, #6 |
| `@vladmandic/human` | 3.3.6 | MIT | Person detection, pose estimation | #2 |
| `@tensorflow/tfjs-backend-wasm` | 4.22.0 | Apache-2.0 | TF.js WASM backend | #2 |
| `@tensorflow/tfjs-node` | not declared | Apache-2.0 | Native TF backend (needed for integration tests) | #2 (missing) |
| `elysia` | latest | MIT | Cloudflare API framework | main |
| `fastapi` | latest | MIT | Python sidecar API | main |
| `requests` | latest | Apache-2.0 | HTTP client for sidecar | main |
| MediaPipe face landmarker | latest | Apache-2.0 | Face detection (Python sidecar) | main |
| GPUI | (Rust) | MIT | Desktop UI | main |

### 14.2 External Services (Not Yet Integrated)

| Service | Purpose | Status |
|---------|---------|--------|
| OBS Studio WebSocket | Live production control | NOT_IMPLEMENTED |
| Twitter/X Spaces API | Spaces integration | NOT_IMPLEMENTED |
| Castopod / RSS | Podcast hosting | NOT_IMPLEMENTED |
| Spotify for Creators | Audio/video distribution | NOT_IMPLEMENTED |
| YouTube Data API | Video upload | NOT_IMPLEMENTED |
| Patreon API | Membership content | NOT_IMPLEMENTED |
| TikTok/Instagram/Facebook APIs | Social publishing | NOT_IMPLEMENTED |
| pyannote.audio | Speaker diarisation | NOT_EVALUATED |
| Whisper / transcription | Speech-to-text | NOT_EVALUATED |
| Cloudflare Workers | Edge compute | Partially used (API only) |
| Cloudflare R2 | Object storage | Used by RADARSite, not dUMb |
| Cloudflare D1 | Database | Used by RADARSite, not dUMb |

---

## 15. Security Limitations

| # | Limitation | Severity | Description |
|---|------------|----------|-------------|
| 1 | No authentication | CRITICAL | Engine API has zero auth; loopback-only binding is the only protection. Must add auth before any remote deployment. |
| 2 | No authorization | CRITICAL | No role-based access control for publishing, recording, or live controls. |
| 3 | No credential management | HIGH | No secret storage mechanism. OBS WebSocket credentials, platform API keys would be in env vars or config files. |
| 4 | SSRF surface | MEDIUM | PR #5 implements SSRF rejection for Vimeo/Drive ingestion (good), but YouTube metadata endpoint needs review. |
| 5 | Path traversal | LOW | PR #1 implements safe path regex for exports; Python sidecar uses similar guards. |
| 6 | CORS | LOW | PR #1 implements origin allowlist for engine API. |
| 7 | No audit logging | MEDIUM | No logging of who did what (publishing, deletion, configuration changes). |
| 8 | Hardcoded URLs in RADARSite | MEDIUM | Live stream URLs hardcoded; could leak internal endpoints if not careful. |
| 9 | No rate limiting | MEDIUM | Engine API has no rate limiting; could be abused if exposed. |
| 10 | Source media exposure | LOW | PR #1 implements path redaction in public responses; verify all routes. |

---

## 16. Hardware Dependencies

| # | Hardware | Status | Notes |
|---|----------|--------|-------|
| 1 | FFmpeg-compatible CPU | REQUIRED | All media processing is CPU-based FFmpeg. No GPU acceleration configured. |
| 2 | GPU (optional) | NOT_CONFIGURED | `@tensorflow/tfjs-node` could use GPU but is not declared. |
| 3 | Audio interface / recorder | BLOCKED_BY_HARDWARE | Hardware adapter interface exists (PR #3) but no concrete implementation. Awaiting specific recorder model. |
| 4 | Microphones (up to 4) | BLOCKED_BY_HARDWARE | No microphone assignment or aggregation implemented. |
| 5 | Cameras (up to 4) | BLOCKED_BY_HARDWARE | No camera assignment implemented. OBS will handle camera capture externally. |
| 6 | OBS Studio workstation | BLOCKED_BY_HARDWARE | OBS integration not started; requires dedicated workstation. |
| 7 | iPhone / mobile device | OPTIONAL | Mobile-first UI designed but no native app; browser-based. |

---

## 17. Proposed Final Architecture

### 17.1 System Context

```
                         ┌─────────────────┐
                         │   RADARSite     │
                         │   (Next.js)     │
                         └────────┬────────┘
                                  │ HTTPS
                         ┌────────▼────────┐
                         │  dUMb Control   │
                         │  Plane API      │
                         │  (Cloudflare)   │
                         └────────┬────────┘
                                  │
              ┌───────────────────┼───────────────────┐
              │                   │                   │
     ┌────────▼────────┐ ┌────────▼────────┐ ┌────────▼────────┐
     │  Session        │ │  Job            │ │  Asset          │
     │  Manager        │ │  Orchestrator   │ │  Manifest       │
     │  (PostgreSQL)   │ │  (Queue)        │ │  (R2/S3)        │
     └─────────────────┘ └─────────────────┘ └─────────────────┘
              │                   │                   │
              └───────────────────┼───────────────────┘
                                  │
                    ┌─────────────▼──────────────┐
                    │   Processing Workers       │
                    │   (Studio workstation /    │
                    │    local machine)          │
                    │                            │
                    │  ┌──────────────────────┐  │
                    │  │ Clipping Engine      │  │
                    │  │ SONiC Audio Engine   │  │
                    │  │ KEYNOTE Generator    │  │
                    │  │ OBS Controller       │  │
                    │  │ Speech Intelligence  │  │
                    │  └──────────────────────┘  │
                    └────────────────────────────┘
```

### 17.2 Core Modules

| # | Module | Status | Priority |
|---|--------|--------|----------|
| 1 | Podcast Session Manager | NOT_IMPLEMENTED | P0 |
| 2 | Intelligent Clipping Engine | EXISTS (PR #1/#2/#5) | P0 — reconcile |
| 3 | OBS Live Production Engine | NOT_IMPLEMENTED | P1 |
| 4 | SONiC Audio Engineering Engine | EXISTS (PR #3/#6) | P0 — reconcile |
| 5 | SONiC KEYNOTE | NOT_IMPLEMENTED | P1 |
| 6 | Twitter/X Spaces Bridge | NOT_IMPLEMENTED | P2 |
| 7 | RADAR Programming Intelligence | NOT_IMPLEMENTED | P2 |
| 8 | Podcast Distribution Engine | NOT_IMPLEMENTED | P2 |
| 9 | Self-hosted Podcast RSS service | NOT_IMPLEMENTED | P2 |
| 10 | Social Publishing Scheduler | NOT_IMPLEMENTED | P2 |
| 11 | Analytics and Performance Intelligence | NOT_IMPLEMENTED | P3 |
| 12 | RADARSite Integration | PARTIALLY_EXISTS | P1 |

### 17.3 Data Model

```
Episode (canonical identity)
├── id (UUID)
├── title
├── description
├── hostIdentity
├── status (DRAFT → PREPARING → READY → RECORDING → LIVE → PROCESSING →
│           REVIEW → APPROVED → SCHEDULED → PUBLISHED → ARCHIVED)
├── participants[] (max 4)
│   ├── id, name, role (host/co-host/guest/artist)
│   ├── microphoneAssignment
│   └── cameraAssignment
├── recordingConfig
├── obsConfig
├── spacesMetadata
├── audioProcessingConfig
├── keynoteConfig
├── distributionConfig
├── assetManifest[]
├── transcript
├── clipReferences[]
├── editorialDecisions[]
├── publishingCalendar[]
├── approvalHistory[]
├── externalPublicationIds{} 
└── analyticsReferences[]

Asset
├── id
├── episodeId
├── type (audio_master, video_master, clip_9x16, clip_1x1, clip_16x9, etc.)
├── sourcePath (private)
├── publicUrl (signed)
├── checksum
├── duration
├── format
├── provenance{}
└── rightsStatus

Job
├── id
├── episodeId
├── type (clipping, mastering, restoring, mixing, keynote, rendering, publishing)
├── status (QUEUED → RUNNING → COMPLETED → FAILED)
├── inputAssets[]
├── outputAssets[]
├── config{}
├── startedAt
├── completedAt
├── error
└── retryCount
```

---

## 18. Integration Order

Based on the dependency analysis, the recommended integration order is:

### Phase 0: Audit (THIS DOCUMENT)
- [x] Repository audit
- [x] Branch/PR graph
- [x] Feature classification

### Phase 1: Reconciliation (CRITICAL — do first)
1. **Fix PR #1 conflicts with main.** Rebase `feature/intelligent-clipping-engine` onto current `main`.
2. **Fix PR #2 conflicts with PR #1.** Rebase `feature/visual-intelligence-core` onto updated PR #1 branch.
3. **Verify PR #4 (character lock)** is correctly included in PR #2 branch.
4. **Resolve PR #5 vs PR #3/#6 conflict.** Both modify shared engine files. Option A: Merge PR #3 → PR #6 first, then rebase PR #5 onto the combined branch. Option B: Merge PR #5 first, then rebase PR #3/#6. **Recommended: Option A** (audio chain is deeper in dependency graph).
5. **Fix CI failures** on PR #5 and main.
6. **Fix the vision integration test guard** (silent skip bug).

### Phase 2: Foundation (after reconciliation)
7. Create integration branch `integration/radar-podcast-platform` from the reconciled chain.
8. Merge all reconciled PRs into integration branch.
9. Run full regression test suite.
10. Create PR from integration branch → main.

### Phase 3: New Development (on integration branch or subsequent PRs)
11. Podcast Session Manager (shared episode model)
12. Job orchestration layer
13. OBS WebSocket integration
14. Speech-to-text and diarisation
15. SONiC KEYNOTE
16. Distribution engine and RSS
17. RADARSite live station contract
18. Publishing scheduler
19. Analytics

### Phase 4: Hardening
20. Authentication and authorization
21. Credential management
22. Security audit
23. End-to-end testing
24. Production handover

---

## 18. Estimated Effort

| Phase | Description | Estimate |
|-------|-------------|----------|
| 0 | Audit (completed) | — |
| 1 | PR reconciliation and conflict resolution | 2–4 days |
| 2 | Integration branch + regression testing | 1–2 days |
| 3 | Podcast Session Manager + job orchestration | 3–5 days |
| 4 | OBS WebSocket integration + live director | 5–7 days |
| 5 | Speech-to-text + diarisation + editorial intelligence | 5–10 days |
| 6 | SONiC KEYNOTE | 3–5 days |
| 7 | Twitter/X Spaces bridge | 2–3 days |
| 8 | RSS + distribution engine | 5–7 days |
| 9 | Social adapters + scheduler | 5–7 days |
| 10 | RADARSite live station integration | 2–3 days |
| 11 | Analytics | 2–3 days |
| 12 | Security hardening + auth | 3–5 days |
| 13 | End-to-end testing + handover | 3–5 days |
| **Total** | | **~40–60 days** |

*Estimates assume solo developer. Parallel work can reduce calendar time.*

---

## 19. Blockers

| # | Blocker | Type | Impact |
|---|---------|------|--------|
| 1 | PR #1 and #2 merge conflicts | TECHNICAL | Cannot merge existing work cleanly |
| 2 | PR #5 CI failing (1/6 success rate) | TECHNICAL | Build 04 branch unstable |
| 3 | Vision integration test silently skipped | TECHNICAL | Person detection not actually verified |
| 4 | No anchor voice ZIP attached | WAITING_FOR_AUTHORIZATION | Cannot build Anchor Voice Profile |
| 5 | No KEYNOTE reference instrumental attached | WAITING_FOR_AUTHORIZATION | Cannot study desired keyboard timbre |
| 6 | No OBS workstation available | WAITING_FOR_HARDWARE | Cannot test live production |
| 7 | No podcast recording hardware | WAITING_FOR_HARDWARE | Cannot test multi-mic capture |
| 8 | No platform API credentials | WAITING_FOR_AUTHORIZATION | Cannot test distribution adapters |
| 9 | No Twitter/X Spaces API access | WAITING_FOR_AUTHORIZATION | Cannot build Spaces bridge |
| 10 | Visual design reference not provided | WAITING_FOR_AUTHORIZATION | UI styling on hold per PART Q |
| 11 | No self-hosted RSS server evaluated | TECHNICAL | Need to evaluate Castopod vs custom |
| 12 | Main branch CI failing | TECHNICAL | CI pipeline unstable on main |

---

## 20. Exact Next Action

**Recommended immediate next step:**

1. **Create integration branch** from `main`:
   ```bash
   git checkout -b integration/radar-podcast-platform main
   ```

2. **Fetch and reconcile PR #1:**
   ```bash
   git fetch origin feature/intelligent-clipping-engine
   git merge origin/feature/intelligent-clipping-engine
   # Resolve conflicts deliberately
   ```

3. **Continue merging PR #2, #3, #6, #5** in dependency order, resolving shared-file conflicts.

4. **Run full test suite** on the integration branch.

5. **Create PR** from integration branch → main for review.

**Alternative:** If the product owner prefer to keep PRs independent, we can instead:
- Fix conflicts on each PR branch individually (rebase each onto its base)
- Fix CI on each branch
- Merge PRs sequentially: #1 → #2 → #3 → #6, then handle #5 separately

**Awaiting from product owner:**
- Anchor voice ZIP archive
- KEYNOTE reference instrumental
- Visual design reference (or confirmation to proceed with functional-only UI)
- Confirmation of integration strategy (single integration branch vs sequential PR merges)

---

## Appendix A: Repository File Inventory

### dUMb — main branch

```
├── apps/
│   ├── api/src/index.ts          (15 lines, Elysia Cloudflare API)
│   ├── desktop/src/               (GPUI Rust desktop shell)
│   └── web/
│       ├── src/features/dom-clipping/ClippingStudio.tsx
│       ├── src/routes/ (editor, index, __root)
│       └── src/components/ui/ (40+ shadcn/ui components)
├── services/clipping/
│   ├── app.py                    (423 lines, FastAPI + MediaPipe)
│   └── tests/test_app.py
├── crates/                         (Rust workspace)
├── brand/
├── .github/workflows/              (CI: Bun CI, FFmpeg builds)
└── README.md                       (OpenCut branding — not yet rebranded)
```

### dUMb — PR branches add:

```
apps/engine/
├── src/
│   ├── core.mjs                  (project/job/store management)
│   ├── media.mjs                 (FFmpeg/FFprobe wrappers)
│   ├── server.mjs                (HTTP API server)
│   ├── store.mjs                 (JSON file persistence)
│   ├── cli.mjs                   (CLI entry)
│   ├── audio.mjs                 (PR #3: audio mastering)
│   ├── hardware.mjs              (PR #3: hardware adapter interface)
│   ├── music.mjs                 (PR #5: music video analysis)
│   ├── sources.mjs               (PR #5: multi-source ingestion)
│   ├── zip.mjs                   (PR #5: ZIP export)
│   ├── vision/
│   │   ├── index.mjs             (PR #1: vision module)
│   │   ├── model.mjs             (PR #1: model manifest)
│   │   ├── pipeline.mjs          (PR #2: vision pipeline)
│   │   ├── tracker.mjs           (PR #2: multi-person tracker)
│   │   ├── runtime.mjs           (PR #2: detection runtime)
│   │   ├── contract.mjs          (PR #2: vision contract)
│   │   ├── association.mjs       (PR #1: identity association)
│   │   ├── framing.mjs           (PR #1: crop framing)
│   │   ├── observations.mjs      (PR #1: tracking observations)
│   │   ├── inference-client.mjs  (PR #1: inference client)
│   │   ├── inference-worker.mjs  (PR #1: inference worker)
│   │   └── install-model.mjs     (PR #1: model installer)
│   └── sonic/                    (PR #6: SONiC engine)
│       ├── profiles.mjs          (8 delivery profiles)
│       ├── analyze.mjs           (diagnostic analysis)
│       ├── chain.mjs             (adaptive chain builder)
│       ├── master.mjs            (mastering pipeline)
│       ├── restore.mjs           (audio restoration)
│       ├── mix.mjs               (multitrack mixing)
│       ├── director.mjs          (job director)
│       └── routes.mjs            (/api/sonic/* routes)
├── test/                           (60+ test files across PRs)
├── docs/
│   ├── AUDIO_MASTERING.md        (PR #3)
│   ├── MODEL_SELECTION.md        (PR #2)
│   ├── MOBILE_ARCHITECTURE.md    (PR #2)
│   ├── MUSIC_VIDEO_ARCHITECTURE.md (PR #5)
│   ├── SOURCE_ADAPTERS.md        (PR #5)
│   ├── SONIC_ARCHITECTURE.md     (PR #6)
│   ├── SONIC_AUDIT.md            (PR #6)
│   └── sonic-agents/             (PR #6: AI agent definitions)
└── package.json
```

### RADARSite — podcast components:

```
src/
├── components/marketing/
│   ├── DimbPodcast.tsx           (242 lines, podcast landing section)
│   ├── DimbPodcast.module.css
│   ├── RadarIpodPlayer.tsx       (216 lines, reusable pod player)
│   ├── RadarIpodPlayer.module.css
│   └── ... (other marketing components)
├── app/(marketing)/radarmusic/podcast/
│   └── page.tsx                  (27 lines, podcast page)
└── types/radar-playlists.ts      (player type definitions)
```

---

*End of audit. This document should be updated as implementation progresses.*
