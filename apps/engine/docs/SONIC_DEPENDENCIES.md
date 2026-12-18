# SONiC DSP Toolchain — Dependency & License Audit

**Date:** 2026-12-18
**Engine Version:** 2.0

---

## Current Dependencies (All Open Source)

### Core Rendering

| Dependency | Version | License | Purpose | Status |
|------------|---------|---------|---------|--------|
| FFmpeg | System (8.x in CI) | LGPL-2.1-or-later / GPL-2.0-or-later | Audio/video processing backbone | ✅ In use |
| FFprobe | System (8.x in CI) | LGPL-2.1-or-later / GPL-2.0-or-later | Media inspection | ✅ In use |

### JavaScript Runtime

| Dependency | Version | License | Purpose | Status |
|------------|---------|---------|---------|--------|
| Node.js | >=22.12.0 | MIT | JavaScript runtime | ✅ Required |
| @vladmandic/human | 3.3.6 | MIT | Person detection (video, not audio) | ✅ In use (vision) |
| @tensorflow/tfjs-backend-wasm | 4.22.0 | Apache-2.0 | TF.js WASM backend | ✅ In use (vision) |
| @tensorflow/tfjs-converter | 4.22.0 | Apache-2.0 | TF.js model converter | ✅ In use (vision) |

---

## Evaluated but NOT Integrated

### Essentia (C++ audio analysis library)

| Aspect | Detail |
|--------|--------|
| Source | https://essentia.upf.edu/ |
| License | **AGPL-3.0** (copyleft) |
| Purpose | Spectral analysis, tempo, key detection, music similarity |
| Decision | **NOT integrated** — AGPL-3.0 copyleft incompatible with MIT project license |
| Alternative | FFmpeg's built-in filters provide sufficient spectral analysis for current needs |
| Future | Could be isolated behind a separate AGPL-licensed adapter if needed |

### DeepFilterNet / RNNoise (AI denoising)

| Aspect | Detail |
|--------|--------|
| Source | https://github.com/Rikorose/DeepFilterNet |
| License | MIT (DeepFilterNet), MIT (RNNoise) |
| Purpose | Neural network-based noise reduction |
| Decision | **NOT integrated** — requires Python runtime, model download, significant CPU/memory |
| Current alternative | FFmpeg `afftdn` provides adequate spectral denoising |
| Future | Could be evaluated for speech restoration specifically |

### LSP Plugins (LV2 audio plugins)

| Aspect | Detail |
|--------|--------|
| Source | https://lsp-plug.in/ |
| License | MIT |
| Purpose | Parametric EQ, multiband compression, de-esser, clipper |
| Decision | **NOT integrated** — requires LV2 plugin host (jalv, lv2ls), fragile for server runtime |
| Current alternative | FFmpeg filters (`equalizer`, `acompressor`, `deesser`, `alimiter`) cover these use cases |
| Future | Could be evaluated if FFmpeg filters prove insufficient |

### libsoxr (high-quality resampling)

| Aspect | Detail |
|--------|--------|
| Source | https://sourceforge.net/projects/soxr/ |
| License | LGPL-2.1 |
| Purpose | High-quality sample rate conversion |
| Decision | **NOT integrated** — FFmpeg's `swresample` (libswresample) provides adequate quality |
| Current alternative | FFmpeg `aresample` filter with `resampler=soxr` option available |

### libebur128 (independent loudness measurement)

| Aspect | Detail |
|--------|--------|
| Source | https://github.com/jiixyj/libebur128 |
| License | MIT |
| Purpose | Independent EBU R128 loudness measurement |
| Decision | **NOT integrated** — FFmpeg's `loudnorm` and `ebur128` filters provide equivalent measurement |
| Note | FFmpeg's loudnorm uses the same EBU R128 standard; independent measurement is achieved by re-running measurement on the output file |

---

## FFmpeg Filters Used

All processing uses FFmpeg's built-in `libavfilter` filters. No external plugin host required.

| Filter | Purpose | Used For |
|--------|---------|----------|
| `loudnorm` | EBU R128 loudness normalization | Two-pass loudness targeting |
| `ebur128` | EBU R128 measurement | Momentary/short-term loudness |
| `astats` | Signal statistics | Peak, RMS, DC offset, crest factor, noise floor |
| `afftdn` | Spectral denoising | Noise reduction |
| `adeclip` | Declipping | Clipping repair |
| `adeclick` | Declicking | Click/pop removal |
| `highpass` / `lowpass` | Filtering | Rumble removal, band splitting |
| `lowshelf` / `highshelf` | Shelving EQ | Tonal balance correction |
| `equalizer` | Parametric EQ | Corrective EQ, presence boost |
| `acompressor` | Dynamics compression | Dynamic control |
| `deesser` | De-essing | Sibilance control |
| `alimiter` | True-peak limiting | Output ceiling enforcement |
| `stereotools` | Mid-side processing | Stereo width, mono compatibility |
| `aphasemeter` | Phase analysis | Stereo correlation measurement |
| `silencedetect` | Silence detection | Dropout detection |
| `volumedetect` | Volume analysis | Clipping detection |
| `acrusher` | Bit reduction/saturation | Harmonic enhancement |
| `pan` | Channel mixing | Mid-side extraction |
| `aresample` | Resampling | Sample rate conversion |

---

## Dependency Policy

1. **Prefer FFmpeg built-in filters** over external dependencies
2. **No paid services** — all processing is local
3. **No undocumented binaries** — only system FFmpeg/FFprobe
4. **License compatibility** — MIT/Apache-2.0/LGPL only (no AGPL)
5. **Pin versions** — Node.js >=22.12.0, FFmpeg system version
6. **Document fallbacks** — if a filter is unavailable, the chain skips that stage

## Installation Requirements

### Ubuntu/Debian
```bash
sudo apt install ffmpeg ffprobe
```

### macOS
```bash
brew install ffmpeg
```

### Windows
```bash
# Download from https://ffmpeg.org/download.html
# Add to PATH
```

### Verification
```bash
ffmpeg -version
ffprobe -version
ffmpeg -filters | grep -E "loudnorm|afftdn|acompressor|alimiter"
```

## CPU & Memory Requirements

| Operation | CPU | Memory | Notes |
|-----------|-----|--------|-------|
| Probe | Low | Low | < 1 second |
| Loudness analysis | Medium | Medium | Real-time or faster |
| Band energy (8 bands) | Medium | Medium | ~8x probe time |
| Mastering render | High | High | Depends on duration and filters |
| RMQI scoring | Low | Low | Pure computation |

## License Summary

| Component | License | Compatibility |
|-----------|---------|---------------|
| dUMb project | MIT | — |
| FFmpeg | LGPL-2.1/GPL-2.0 | ✅ Compatible (system dependency) |
| Node.js | MIT | ✅ Compatible |
| @vladmandic/human | MIT | ✅ Compatible |
| @tensorflow/tfjs | Apache-2.0 | ✅ Compatible |
| Essentia | AGPL-3.0 | ❌ NOT compatible (not used) |
