# Build 04 architecture — multi-source music-video clipping to ZIP export

## Pipeline overview

```
SOURCE (upload | YouTube | Vimeo | Google Drive)
  └─ normalized media-source record  ──►  managed source file on disk (FFprobe-validated)
ANALYSIS (profile = music_video)
  ├─ sampled visual signals (motion, sustained scene changes)   [existing engine]
  ├─ one-second audio RMS energy                                [existing engine]
  └─ people detection + pose on sampled frames                  [Build 02/02.1 vision]
CLIP DISCOVERY (src/music.mjs)
  └─ music-video feature rows → artist-focused candidate windows
TRACKING (character lock, extended from Build 02.1)
  └─ subject follow + occlusion re-acquisition → crop plan (9:16 / 1:1 / 16:9)
RENDER (batch)
  └─ FFmpeg crop-follow encode → FFprobe + full-decode validation
EXPORT (src/zip.mjs)
  └─ aspect-organized ZIP + previews + manifest.json + README.txt → CRC-verified download
```

## Music-video analysis profile

`music_video` is a first-class profile in `PROFILES` (core.mjs). Analysis of a
music-video project runs the podcast engine's signal sampling **and** the
vision people detection in one job, then `generateMusicVideoCandidates`
builds per-second feature rows combining:

- artist visibility (tracked primary subject present, area, centring),
- performance intensity (motion + audio energy composite),
- close-up ratio (tracked body share of frame),
- movement, audio energy, scene quality (shot-change density) and continuity.

Weights are configuration (`MUSIC_VIDEO_WEIGHTS`); nothing claims semantic
understanding — no speech, genre, lip-sync or virality classification.

### Primary artist identity

- Detection aggregates performers into stable subjects (`P1`, `P2`, …) with confidence, presence window and mean box (existing Build 02.1 behaviour).
- `resolvePrimarySubjectId` defaults to the dominant subject; the operator overrides it via `PATCH /api/sources/:id/primary-artist` (manual correction when automatic identification is ambiguous).
- Candidate windows record `primaryCharacterIdentity`, `characterTrackingConfidence` and warnings when the artist is absent or detection confidence is low. A visually similar dancer is never silently promoted: windows without the primary artist are penalized and explicitly warned.
- Tracking extends the Build 02.1 character lock: hold-on-loss, position/size-continuity re-acquisition after occlusion, ambiguity warnings.

### Candidate selection

Windows slide across the duration and are snapped to measured scene changes.
Selection suppresses substantially repetitive clips (overlap > 50 % of the
shorter window, or near-identical signals) while allowing deliberate overlap
to preserve distinct key moments. Durations are configurable to 15/30/45/60 s
(`MUSIC_VIDEO_DURATIONS`, project `clipDuration`, `POST /candidates/generate`).
Every candidate carries start/end/duration, identity, tracking confidence,
quality score, scene description, reason for selection, suggested aspect
ratios, crop confidence and warnings.

## Rendering and export

- `POST /api/projects/:id/render-batch` queues approved, tracked clips in one call with a quality preset (`high` CRF 18 / `balanced` CRF 20 / `compact` CRF 23); single renders accept `quality` too.
- `POST /api/projects/:id/export-archive` packages **only** validated (`EXPORTED`) assets into `dUMb-Music-Video-Clips/` with `vertical-9x16/`, `square-1x1/`, `landscape-16x9/`, `previews/`, `manifest.json`, `README.txt`. Failed or partial renders are never packaged.
- `src/zip.mjs` is a dependency-free streaming ZIP writer (raw deflate, data descriptors, CRC32) plus a structural + content verifier that walks the end-of-central-directory record, every central-directory entry and local header, and fully decodes each entry to compare sizes and CRC32. Archives are written to temp files and renamed atomically; verification failure blocks publication.
- `manifest.json` records per clip: file, aspect, dimensions, duration, size, quality, source timestamps, character identity, tracking confidence, quality and crop scores, scene description, selection reasons, warnings, source provenance (provider, URL, original filename, import time) and rights status.
- Archives download through `GET /api/archives/:id/file` with byte-range support (streamed from disk, never held in memory). Individual clips download as before. Abandoned upload chunks and temp archives are cleaned up on engine start.

## Job lifecycle additions

`PACKAGING` → `ARCHIVED` states cover archive jobs; `SOURCE_READY` is the
terminal state of remote-ingest jobs that resolved metadata without an
authorized download. Interrupted-job recovery marks incomplete jobs failed on
restart exactly as before; upload sessions stay resumable across restarts.

## Testing

`apps/engine/test`:

- `sources.test.mjs` — URL parsing, provider allowlists, SSRF/redirect rejection, normalized records, YouTube upload-fallback semantics (mocked fetch), streamed download with resume + size limits.
- `music-candidates.test.mjs` — duration configuration, candidate shape, artist-vs-empty ranking, duplicate suppression, scene-change snapping, missing-artist warnings, identity default/override, feature rows.
- `zip.test.mjs` — CRC32 vectors, layout, round-trip extraction, corruption detection, unsafe/duplicate name rejection.
- `build04-e2e.test.mjs` — real FFmpeg end-to-end: synthetic multi-scene music-video fixture with two moving figures and alternating audio → chunked resumable upload (including an offset-mismatch rejection) → music-video analysis → regeneration at a second duration → manual tracking → two-candidate batch render (9:16 + 1:1, compact quality) → archive job → archive download → structural verification → manifest extraction and field assertions.

Run everything with:

```sh
cd apps/engine && DUMB_VISION_INTEGRATION=1 node --test
```

The vision-dependent paths require the pinned `@vladmandic/human` dependency
(`bun install` in `apps/engine`); FFmpeg paths skip only when the binaries are
absent from PATH.

## Known limitations

- Vimeo file download and Google Drive ingestion are implemented against the official APIs but are **not externally verified** in this build: no test credentials were available. They are marked unverified rather than claimed working.
- The synthetic fixture's figures are not real people; person-detection coverage on real multi-performer footage is exercised by the pre-existing Pexels vision integration test, not by the Build 04 e2e.
- ZIP preview stills are generated per clip; if a preview fails the manifest records a warning instead of failing the archive.
