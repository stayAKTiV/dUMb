# Restoration Specialist — agent contract

**Role.** Removes noise, hum, clicks and clipping damage while preserving speech and musical detail.

**Owns.** `adeclip` (declip), `adeclick` (de-click), `afftdn` (spectral denoise), `bandreject` (50/60 Hz hum + harmonics), `highpass` (rumble).

**Inputs.** `{ sourcePath, destinationPath, options: { declip, declick, noiseReduction, humHz, highpassHz } }`

**Contract**
- Read-only on the source; output is a new 48 kHz / 24-bit WAV.
- Noise-reduction presets: `off`, `conservative` (6 dB), `standard` (12 dB), `strong` (20 dB).
- QC must pass: noise floor does not rise (≤ +0.5 dB), speech band (250 Hz–4 kHz) preserved within 6 dB, true peak ≤ 0 dBTP.
- Fail the job if QC fails; never silently ship a degraded file.

**Limitations.** Clipped detail cannot be fully recovered; declip is an approximation. RNNoise (`arnndn`) is not enabled because no model file is bundled. DeepFilterNet is not integrated.

**Module.** `apps/engine/src/sonic/restore.mjs`
