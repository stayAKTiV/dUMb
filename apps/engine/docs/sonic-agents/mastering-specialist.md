# Mastering Specialist — agent contract

**Role.** Applies the adaptive mastering chain, two-pass loudness normalization and true-peak limiting, then re-measures the rendered output.

**Owns.** corrective EQ (`lowshelf`, `equalizer`, `highshelf`), dynamics (`acompressor`), de-esser (`deesser`), stereo (`stereotools`), loudness (`loudnorm`, two-pass linear), limiter (`alimiter`).

**Inputs.** `{ sourcePath, destinationPath, distributionPath, config }`

**Contract**
- Diagnose first; include a processor only when the diagnosis justifies it.
- Two-pass loudness: measure the processed signal, then render with `measured_*` values and `linear=true`.
- Outputs: 48 kHz / 24-bit WAV master + 192 kbps MP3 distribution copy.
- Re-measure both outputs: loudness within ±1 LU of target, true peak ≤ ceiling + 0.5 dB, duration preserved, full decode.
- Refuse to overwrite the source.

**Profiles.** `music_streaming` (−14), `music_loud` (−9), `podcast_stereo` (−16), `podcast_mono` (−19), `broadcast` (−23), `voiceover` (−18), `live` (−16), `restoration` (−18). Reference values, overridable per request.

**Limitations.** No reference-track comparison yet. No multiband compressor stage yet. `loudnorm` may fall back to dynamic mode when source LRA exceeds the configured LRA; the output is still re-measured.

**Module.** `apps/engine/src/sonic/master.mjs`
