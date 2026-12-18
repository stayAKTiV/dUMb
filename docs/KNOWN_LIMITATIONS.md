# Known Limitations

**Date:** 2026-12-18

---

## Engine Limitations

### Authentication & Authorization
- **No authentication** on any API route
- **No authorization** or role-based access control
- **No session management** or ownership model
- Loopback binding is the only access control

### Persistence
- JSON file store (`store.mjs`), not a database
- No concurrent access control or locking
- No migration path for schema changes
- No encryption at rest
- No backup/restore mechanism

### Job Model
- In-memory job map + JSON persistence
- No distributed job queue
- No priority queues or scheduling
- No retry with backoff
- No dead letter queue
- Jobs marked FAILED on restart (not resumed)

### Vision / AI
- Person detection uses `@vladmandic/human` 3.3.6 (CenterNet + MoveNet)
- Integration test silently skips due to broken `require.resolve` guard
- No speaker diarisation
- No speech-to-text
- No emotion detection
- No viral/engagement prediction
- Track IDs are short-term spatial associations, NOT identity recognition

### Audio
- Fixed podcast preset (no de-essing, noise reduction, or multiband dynamics)
- `loudnorm` falls back to dynamic mode when source LRA exceeds range
- MP3 encoder delay can shift duration by tens of ms
- One active mastering job per source (deduplicates, doesn't queue)
- Hardware adapter interface exists but no concrete implementation

### Multi-source Ingestion
- **YouTube:** Metadata only. Original file download blocked by platform ToS. Returns `UPLOAD_FALLBACK_REQUIRED`.
- **Vimeo:** Implemented but NOT verified with real credentials (`DUMB_VIMEO_ACCESS_TOKEN` unavailable in test environment)
- **Google Drive:** Implemented but NOT verified with real credentials (`DUMB_GDRIVE_*` unavailable)
- SSRF protection implemented (DNS-based rejection, redirect caps, size limits)

### SONiC
- Director is rule-based, not LLM-based
- 8 delivery profiles available
- Restoration QC checks: noise floor must not rise, speech band preserved
- No source separation or stem recovery

### Web UI
- Connected to local engine only (no authentication)
- Mobile-first responsive design
- No offline support
- No real-time collaboration

### Python Sidecar (main branch)
- FastAPI service on `127.0.0.1:8791`
- MediaPipe face landmarker model
- In-memory job storage (no persistence)
- 2-hour TTL on jobs
- Alternative to Node.js engine, not integrated with it

## Security Limitations

See `docs/SECURITY_AUDIT.md` for full details. Critical: no authentication, no authorization, no secret management.

## Hardware Requirements

- **CPU:** FFmpeg processing is CPU-based. No GPU acceleration configured.
- **RAM:** Recommended 8GB+ for media processing
- **Storage:** Local disk for source media, exports, and JSON store
- **Audio interface:** Not implemented (hardware adapter interface only)
- **Microphones:** Not implemented (max 4 participants planned)
- **Cameras:** Not implemented (OBS handles capture externally)
- **OBS workstation:** Not implemented

## Platform Limitations

- Twitter/X Spaces: Not implemented
- Spotify: Not implemented
- Apple Podcasts: Not implemented
- YouTube: Not implemented (only metadata resolution in PR #5)
- Patreon: Not implemented
- TikTok/Instagram/Facebook: Not implemented
- RSS: Not implemented

## Deferred Features

All features in PART E-U of the original specification are deferred except the reconciled engine functionality:
- Podcast Session Manager
- OBS Live Production Engine
- SONiC KEYNOTE
- Twitter/X Spaces Bridge
- RADAR Programming Intelligence
- Podcast Distribution Engine
- Self-hosted RSS
- Social Publishing Scheduler
- Analytics
- RADARSite live station contract
- Mobile control API
- Authentication and authorization
