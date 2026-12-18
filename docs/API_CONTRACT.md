# API Contract

**Date:** 2026-12-18
**Status:** Documented from integrated codebase (PR #1-#6)

---

## Overview

The dUMb engine exposes a loopback-only HTTP API on `127.0.0.1:8788`. All routes are under `/api/`. The API has **no authentication or authorization** — loopback binding is the only access control.

## Core Routes (PR #1)

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/api/projects` | Create project |
| GET | `/api/projects` | List projects |
| GET | `/api/projects/:id` | Get project |
| PATCH | `/api/projects/:id/rights` | Update rights status |
| POST | `/api/projects/:id/sources` | Upload source (streaming) |
| GET | `/api/sources/:id` | Get source |
| GET | `/api/sources/:id/file` | Stream source media |
| GET | `/api/sources/:id/poster` | Get source poster |
| POST | `/api/sources/:id/analyze` | Analyze source for candidates |
| POST | `/api/sources/:id/detect` | Detect people (PR #2) |
| GET | `/api/projects/:id/candidates` | List candidates |
| PATCH | `/api/candidates/:id` | Update candidate |
| POST | `/api/candidates/:id/track` | Manual template tracking |
| POST | `/api/candidates/:id/render` | Render clip |
| GET | `/api/jobs/:id` | Get job status |
| POST | `/api/jobs/:id/cancel` | Cancel job |
| GET | `/api/projects/:id/jobs` | List project jobs |
| GET | `/api/exports/:id/file` | Download export (byte ranges) |

## Audio Mastering Routes (PR #3)

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/api/sources/:sourceId/master-audio` | Queue audio mastering job |
| GET | `/api/audio-exports/:exportId/master` | Get WAV master |
| GET | `/api/audio-exports/:exportId/distribution` | Get MP3 distribution copy |

## Multi-source Routes (PR #5)

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/api/projects/:id/sources/remote` | Ingest remote source (YouTube/Vimeo/Drive) |
| POST | `/api/projects/:id/upload-sessions` | Create resumable upload session |
| GET | `/api/upload-sessions/:id` | Get upload session status |
| PATCH | `/api/upload-sessions/:id` | Append chunk (with `x-upload-offset`) |
| POST | `/api/upload-sessions/:id/complete` | Complete upload session |
| PATCH | `/api/sources/:id/primary-artist` | Set primary artist subject |
| POST | `/api/sources/:id/candidates/generate` | Regenerate music-video candidates |
| POST | `/api/projects/:id/render-batch` | Batch render with quality presets |
| POST | `/api/projects/:id/export-archive` | Create ZIP archive |
| GET | `/api/archives/:id` | Get archive metadata |
| GET | `/api/archives/:id/file` | Download ZIP archive |

## SONiC Routes (PR #6)

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/api/sonic/profiles` | List delivery profiles |
| POST | `/api/sonic/sources/upload` | Upload audio-only source |
| POST | `/api/sonic/analyze` | Diagnostic analysis |
| POST | `/api/sonic/master` | Master with SONiC chain |
| POST | `/api/sonic/restore` | Restore audio |
| POST | `/api/sonic/mix` | Mix multiple tracks |

## Cloudflare API (main branch)

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/` | Status |
| GET | `/health` | Health check |
| POST | `/echo` | Echo body |

## Job States

```
Clipping:  INGESTED → PROBING → PREPARING → ANALYSING → DETECTING_SUBJECTS →
           TRACKING → GENERATING_CANDIDATES → READY_FOR_REVIEW → APPROVED →
           RENDER_QUEUED → RENDERING → VALIDATING → EXPORTED

Audio:     AUDIO_QUEUED → ANALYSING_LOUDNESS → MASTERING → AUDIO_VALIDATING → EXPORTED

Packaging: PACKAGING → ARCHIVED

Terminal:  EXPORTED, ARCHIVED, FAILED, CANCELLED
```

## Authentication

**NONE.** All routes are unauthenticated. The engine binds to loopback (`127.0.0.1`) only. CORS is restricted to an origin allowlist (`localhost:5173`, `localhost:8788`, etc.).

**CRITICAL:** This API must NOT be exposed to the public internet without adding authentication and authorization.
