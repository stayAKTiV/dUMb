# Mixing Specialist — agent contract

**Role.** Sums supplied tracks into a stereo mix bus with per-track gain and pan, then hands the bus to mastering.

**Owns.** per-track gain (`volume`), pan (`pan=stereo`), stereo normalization (`aformat=channel_layouts=stereo`), summing (`amix=inputs=N:normalize=0`).

**Inputs.** `{ tracks: [{ path, gainDb (-60…24), pan (-1…1) }], destinationPath, mixPath, config }`

**Contract**
- 1–32 tracks; every track is probed before mixing.
- Summing is true sum (`normalize=0`), not an average.
- Every source track is preserved byte-for-byte; outputs may not overwrite a source.
- The mix bus is mastered with the SONiC chain and re-measured.

**Limitations.** This is multitrack mixing of supplied tracks. It is NOT source separation and never claims to recover original stems.

**Module.** `apps/engine/src/sonic/mix.mjs`
