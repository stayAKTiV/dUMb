# SONiC Integration Architecture (Phase 1)

Target: RADAR SONiC ENGINE as an independent audio-engineering division inside `dUMb`, built on the
Build 03 engine (`feature/podcast-audio-mastering`). Non-destructive, loopback-only, phone-first.

## 1. Design rules

1. `src/audio.mjs` (Build 03) and all clipping/OBS/vision modules are **frozen** — imported, never edited.
2. All new code lives under `apps/engine/src/sonic/`; routes are additive under `/api/sonic/*`.
3. Every processor is a named stage `{ id, processor, stage, filter, reason }` so the report can explain itself.
4. Every output is re-measured after render; a job is `EXPORTED` only when QC passes.
5. Source files are opened read-only; outputs go to fresh paths under `projects/<id>/exports/<outputId>/`.
6. No claim without a test; tests use real FFmpeg on synthetic fixtures.

## 2. Module map

```
apps/engine/src/
├── audio.mjs          [REUSED — Build 03, untouched] stream detect, loudness parse, podcast master
├── media.mjs          [REUSED] runProcess (spawn/timeout/progress), probeMedia
├── store.mjs          [REUSED] JsonStore, publicProject
├── server.mjs         [ADDITIVE HOOKS ONLY] mounts /api/sonic/* routes
└── sonic/
    ├── profiles.mjs   profiles (music_streaming, music_loud, podcast_stereo/mono, broadcast,
    │                  voiceover, live, restoration), tone/dynamics/noise enums, validation
    ├── analyze.mjs    Phase 2: probeAudio, measureLoudnessReport, measureSignalStats,
    │                  measureBandEnergy, measureStereoCorrelation, detectSilence,
    │                  detectClipping, classifyRecording, diagnoseAudio (+ recommendedChain)
    ├── chain.mjs      Phase 4: buildChain (restore→eq→dynamics→stereo), buildLoudnessTail,
    │                  composeFilter
    ├── master.mjs     Phase 4: masterWithSonic — diagnose → chain → two-pass → render → validate
    ├── restore.mjs    Phase 3: restoreAudio — declip, denoise (afftdn), hum notch, de-click,
    │                  high-pass, restoration QC
    ├── mix.mjs        Phase 4: mixTracks — per-track gain/pan, amix, then master chain
    ├── director.mjs   Phase 5: SONiC Director — classifies job, picks specialists, approves QC
    └── routes.mjs     Phase 6: registerSonicRoutes(server helpers) — /api/sonic/*
```

## 3. Dependency matrix

| Module | Imports (existing) | Imports (SONiC) | External | Phase |
| --- | --- | --- | --- | --- |
| `profiles.mjs` | — | — | — | 1 |
| `analyze.mjs` | `media.runProcess` | — | ffmpeg/ffprobe | 2 |
| `chain.mjs` | — | `profiles.NOISE_PRESETS` | — | 4 |
| `master.mjs` | `media.runProcess` | `analyze`, `chain`, `profiles` | ffmpeg/ffprobe | 4 |
| `restore.mjs` | `media.runProcess` | `analyze`, `profiles` | ffmpeg | 3 |
| `mix.mjs` | `media.runProcess` | `master`, `analyze` | ffmpeg | 4 |
| `director.mjs` | — | `analyze`, `master`, `restore`, `mix`, `profiles` | — | 5 |
| `routes.mjs` | `store`, `server` helpers | `director`, `analyze`, `master`, `restore`, `mix` | — | 6 |

No circular dependencies: profiles ← chain ← master ← mix ← director ← routes; analyze is a leaf used by all.

## 4. Data flow (mastering)

```
source file ──► diagnoseAudio ──► { metadata, loudness, stats, bandEnergy, correlation,
                                    silence, clipping, snr, classification, defects,
                                    strengths, risks, recommendedChain }
                        │
                        ▼
              buildChain(config, diagnosis) ──► stages[]
                        │
                        ▼
   measureLoudnessReport(source, filterPrefix=stages)   ← first pass on processed signal
                        │
                        ▼
   buildLoudnessTail(config, measurement) ──► loudnorm(linear) + alimiter
                        │
                        ▼
   render WAV (48k/24) + MP3 (192k)  ──► validate (probe, decode, re-measure) ──► report
```

## 5. Profiles

| Profile | Domain | LUFS | TP | LRA | Tone | Dynamics |
| --- | --- | --- | --- | --- | --- | --- |
| `music_streaming` | music | −14 | −1.0 | 9 | balanced | natural |
| `music_loud` | music | −9 | −0.3 | 6 | bright | punchy |
| `podcast_stereo` | podcast | −16 | −1.5 | 11 | warm | natural |
| `podcast_mono` | podcast | −19 | −1.5 | 11 | warm | natural |
| `broadcast` | broadcast | −23 | −1.0 | 15 | balanced | natural |
| `voiceover` | voice | −18 | −1.5 | 8 | warm | smooth |
| `live` | live | −16 | −1.0 | 12 | balanced | natural |
| `restoration` | restoration | −18 | −1.5 | 12 | balanced | natural |

Reference values, not universal targets; every field is per-request overridable and validated.

## 6. Restoration model evaluation

| Option | Availability | Licence | Decision |
| --- | --- | --- | --- |
| `afftdn` (FFT spectral denoise) | in stock FFmpeg | LGPL/FFmpeg | **adopted** — default denoiser, `nr/nf` presets conservative/standard/strong |
| `arnndn` (RNNoise) | compiled in FFmpeg, **no model file shipped** | BSD (model) | **evaluated, deferred** — enable by vendoring `*.rnnn` and passing `model=`; no model bundled, so not claimed |
| `adeclick` / `adeclip` | in stock FFmpeg | LGPL/FFmpeg | **adopted** — click and declip restoration |
| `bandreject` hum notch | in stock FFmpeg | LGPL/FFmpeg | **adopted** — 50/60 Hz and harmonics |
| DeepFilterNet | external Rust/Python binary | MIT/Apache-2.0 | **evaluated, optional** — not installed; integration seam only |
| Demucs / source separation | external PyTorch | MIT | **out of scope now** — must not be presented as stem recovery |

## 7. Migration risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Editing shared `server.mjs` breaks clipping routes | high | additive only — one `registerSonicRoutes` hook; full regression run |
| New job states break `canTransition`/restart recovery | medium | reuse existing audio states (`AUDIO_QUEUED`…) or register new states in both tables |
| `loudnorm` dynamic fallback | medium | output re-measured; report notes mode |
| Large/long files memory | medium | FFmpeg streaming only; no full-file buffers in Node; timeouts scale with duration |
| FFmpeg 5.1 vs 8.x filter option drift | low | options used are stable; tests pin behaviour |
| Base branch is PR #3, not `main` | high | branch off #3, PR targets `feature/podcast-audio-mastering`; no merge to `main` |
| Duplicate mastering module | high | `audio.mjs` kept and reused for its primitives; SONiC adds, does not replace |
| Lossy→lossless misrepresentation | medium | report records source codec; no claim of recovered detail |

## 8. Explicitly not built (honest gaps)

- Multitrack true stem separation (source separation ≠ original stems).
- DeepFilterNet model integration; RNNoise model vendoring.
- Web UI workspace (Phase 6 UI) — route layer only in this pass.
- Real-time capture.
- Any deployment, merge or publish.
