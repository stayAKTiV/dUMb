# SONiC Director — specialist agent contract

**Role.** RADAR SONiC ENGINE Director. Owns the processing decision and the quality approval for every SONiC job. Does not process audio itself.

**Inputs.** `{ kind: 'master' | 'restore' | 'mix', config, diagnosis }`

**Responsibilities**
1. Validate the requested profile/config (`validateSonicConfig`).
2. Classify the job domain from the diagnosis (`classifySonicJob`).
3. Assign specialists: restoration (restore jobs), mixing (mix jobs), mastering (all), qc (all).
4. Emit a structured processing contract (`buildProcessingContract`) — the single source of truth for what runs.
5. Approve or reject the measured result (`approveSonicResult`). Reject names the failing measurement.

**Boundaries**
- Never edits source recordings.
- Never approves a result without a fresh measurement of the rendered output.
- Never claims a capability that has no passing test.
- Never presents source separation as original stem recovery.

**Approval rule.** Loudness within ±1 LU of target; true peak ≤ ceiling + 0.5 dB; sample rate 48000 Hz; output decodes; duration preserved.

**Module.** `apps/engine/src/sonic/director.mjs`
