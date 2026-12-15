# dUMb — Intelligent Podcast Production & Clipping Platform

dUMb is a local-first podcast production and clipping platform. Its processing
engine turns long podcast and video recordings into reviewed, validated short
clips with automatic people detection, subject tracking, character-locked
framing, and EBU R128 podcast audio mastering — all on the operator's own
machine with the system FFmpeg. Nothing is uploaded to a cloud processing
service.

Status labels used below: **Implemented** (verified by tests or manual
evidence), **Partial**, **Planned**, **Not deployed**.

## What works today

| Capability | Status | Where |
| --- | --- | --- |
| Media ingestion, FFprobe metadata validation, posters | Implemented | `apps/engine` |
| Content-profile signal analysis (frame difference, scene changes, audio RMS) | Implemented | `apps/engine/src/media.mjs`, `core.mjs` |
| Explainable candidate generation with operator review and editable boundaries | Implemented | `apps/engine/src/core.mjs` |
| Manual subject template tracking and crop planning (9:16 / 1:1 / 16:9) | Implemented | `apps/engine/src/media.mjs` |
| Automatic person detection, multi-person tracking, pose-aware framing | Implemented | `apps/engine/src/vision/` |
| Character Lock: occlusion recovery, subject re-acquisition, identity continuity, crop-boundary protection, ambiguity warnings | Implemented | `apps/engine/src/vision/tracker.mjs`, `pipeline.mjs` |
| Podcast audio mastering: profile selection, voice EQ, compression, two-pass EBU R128 normalization, true-peak limiting, WAV + MP3 export with measured verification | Implemented | `apps/engine/src/audio.mjs`, [docs](apps/engine/docs/AUDIO_MASTERING.md) |
| Job queue with progress, cancellation, restart recovery, export history | Implemented | `apps/engine/src/server.mjs`, `store.mjs` |
| Rights & provenance records (human-review workflow, no publishing) | Implemented | engine API |
| Responsive React operator UI (project workspace, Clip Studio, mobile mastering panel) | Implemented | `apps/web` |
| Desktop shell (GPUI panels) | Partial — scaffold, not part of the processing workflow | `apps/desktop` |
| Remote/mobile processing (phone controls a remote worker) | Planned — architecture assessment only, **not deployed** | [assessment](apps/engine/docs/MOBILE_ARCHITECTURE.md) |
| Multi-user accounts, authentication, cloud storage | Planned — the engine is a single-operator local service | [security model](#security-model) |

## What dUMb deliberately does not do

No speech transcription, word timestamps, speaker diarization or
identification, topic extraction, conversation segmentation, quote extraction,
semantic highlight detection, or virality scoring is implemented. Analysis is
measurable signal work (frame difference, scene changes, audio energy, person
detection and template/pose tracking) plus operator review — not semantic
understanding. Automated publishing, RSS ingestion, and live-recording
automation do not exist.

## Architecture

Four separated layers; today they all run on one machine:

- **Client layer** — `apps/web`: React + Vite + TanStack Start operator UI.
  Project and media management, clip review/editing, job status, export
  management, audio mastering panel.
- **Processing layer** — `apps/engine`: Node.js 22 service driving system
  FFmpeg/FFprobe as argument-array child processes. Clipping, vision and audio
  pipelines. Binds to loopback only; it refuses non-loopback binds.
- **Storage layer** — local data directory (default `~/.dumb/intelligent-clipping`):
  source media, posters, validated exports, and an atomically replaced JSON
  state document (write-queued, schema-checked, 0600/0700 permissions).
- **Job orchestration** — persistent jobs with a validated state machine,
  progress reporting, cancellation, restart recovery, and duplicate-job guards.

`apps/api` is a Cloudflare Worker health-check stub and runs no processing.
`apps/desktop` is an experimental GPUI shell.

Remote processing for phones is designed but **not built**: see
[the mobile architecture assessment](apps/engine/docs/MOBILE_ARCHITECTURE.md)
for the ProcessingProvider seam and the required authentication, TLS,
per-user isolation and quota work before any exposure.

## Getting started

Requirements: Node.js ≥ 22.12, `ffmpeg`/`ffprobe` on `PATH`
(Debian/Ubuntu: `sudo apt-get install ffmpeg`; macOS: `brew install ffmpeg`;
Windows: `choco install ffmpeg`), [proto](https://moonrepo.dev/proto) for the
pinned toolchains, and [Bun](https://bun.sh) for the web app.

```sh
proto use              # install pinned tools
moon run engine:dev    # http://127.0.0.1:8788 (loopback only)
moon run web:dev       # http://localhost:5173
```

Full API walkthrough, media requirements, environment variables
(`DUMB_ENGINE_PORT`, `DUMB_ENGINE_DATA_DIR`, `DUMB_ENGINE_MAX_UPLOAD_BYTES`,
`DUMB_ENGINE_ALLOWED_ORIGINS`), and CLI examples:
[apps/engine/README.md](apps/engine/README.md).

## Tests

Real FFmpeg processing is part of the suite; it skips only when FFmpeg is
absent. From `apps/engine`:

```sh
bun install
bun run test                            # unit + API + real media pipeline tests
DUMB_VISION_INTEGRATION=1 bun run test  # also runs real-model person-detection inference
```

From `apps/web`: `bun install && bun run test`. CI (`.github/workflows/bun-ci.yml`)
runs the same suites on Ubuntu, Windows and macOS hosted runners with FFmpeg
installed and `DUMB_VISION_INTEGRATION=1`.

Mastering targets (verified by measurement in tests, not UI labels):
stereo −16 LUFS, mono −19 LUFS, true peak −1.5 dBTP, loudness range 11 LU.

## Security model

The engine is a **single-operator local service**, not a multi-user system:

- Loopback-only binding is enforced; it is not exposed to the internet.
- Requests are accepted only from approved local UI origins (CORS allowlist;
  wildcards and paths rejected).
- Uploads are size-limited; filenames are sanitized; FFprobe — not the
  filename — decides whether content is media; FFmpeg/FFprobe always run with
  argument arrays (no shell), timeouts, and output caps.
- Internal filesystem paths are stripped from API responses; job/export
  records survive restarts; incomplete jobs are failed explicitly on recovery.
- There is no authentication because there are no users yet — do not expose
  the engine beyond loopback. Multi-user isolation, quotas, and authenticated
  remote processing are **planned, unverified** work; see the
  [mobile architecture assessment](apps/engine/docs/MOBILE_ARCHITECTURE.md).

## Documentation

- [Engine setup, API workflow, limitations](apps/engine/README.md)
- [Audio mastering contract](apps/engine/docs/AUDIO_MASTERING.md)
- [Vision model selection evidence](apps/engine/docs/MODEL_SELECTION.md)
- [Mobile processing architecture](apps/engine/docs/MOBILE_ARCHITECTURE.md)
- [Implementation reports](IMPLEMENTATION_REPORT.md)
- [Changelog](changelog/)

## Contributing & upstream attribution

dUMb's UI and desktop shells are built on [OpenCut](https://github.com/opencut-app/opencut),
used under the [MIT license](LICENSE); OpenCut attribution and licensing
notices are preserved. The dUMb processing engine, vision core, and audio
mastering pipeline are original work in `apps/engine`.

## License

[MIT](LICENSE)
