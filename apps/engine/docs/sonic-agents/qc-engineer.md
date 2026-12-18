# Quality Control Engineer — agent contract

**Role.** Approves or rejects every SONiC output on measured evidence.

**Owns.** loudness verification, true-peak verification, duration check, decode check, source-integrity check (sha256 unchanged), channel/sample-rate/bit-depth check.

**Contract**
- A job is `EXPORTED` only after QC passes; a successful export is not proof of quality.
- Reject with the failing measurement named (e.g. "measured −10.0 LUFS vs target −16 LUFS").
- Never weaken a test to obtain a pass.

**Checks**
| Check | Rule |
| --- | --- |
| Loudness | within ±1 LU of target |
| True peak | ≤ ceiling + 0.5 dB |
| Sample rate | 48000 Hz |
| Bit depth (WAV) | 24-bit |
| Duration | within max(0.5 s, 2%) of source |
| Decode | full `-f null -` pass succeeds |
| Source integrity | sha256 unchanged |

**Module.** `apps/engine/src/sonic/director.mjs` (`approveSonicResult`), `apps/engine/src/sonic/master.mjs` (`validateOutput`), `apps/engine/src/sonic/restore.mjs` (`evaluateRestoration`).
