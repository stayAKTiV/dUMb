# RADARMatrix — SONiC Integration Contracts

**Version:** 2.0
**Date:** 2026-12-18
**Engine:** SONiC Professional Mastering Engine
**RMQI Version:** 1.0

---

## Overview

This document defines the versioned API contracts for integrating RADARMatrix
with the dUMb SONiC audio engineering engine. All contracts are additive —
existing routes are preserved for backward compatibility.

## Authentication & Security

| Aspect | Requirement |
|--------|-------------|
| Transport | Loopback only (`127.0.0.1:8788`) for local engine |
| Remote access | Requires authenticated control plane (future) |
| Credentials | Never in source code, client bundles, or logs |
| Idempotency | Job deduplication by `sourceId` + `kind` |
| Audit | All job states persisted with timestamps |

## API Endpoints

### GET /api/sonic/profiles

List all available profiles and specialists.

**Response:**
```json
{
  "profiles": { ... },           // All SONiC profiles (genre + legacy)
  "genreProfiles": { ... },      // Genre-specific profiles
  "deliveryProfiles": { ... },   // Delivery format profiles
  "specialists": { ... }         // SONiC director specialists
}
```

### POST /api/sonic/sources/upload?projectId={uuid}

Upload audio-only source for SONiC processing.

**Headers:**
- `x-file-name`: Original filename (URL-encoded)
- `Content-Type`: audio/wav, audio/mpeg, etc.

**Response:** `201 Created`
```json
{
  "source": {
    "id": "uuid",
    "projectId": "uuid",
    "originalFilename": "track.wav",
    "metadata": { ... },
    "mediaUrl": "/api/sources/{id}/file"
  }
}
```

### POST /api/sonic/analyze

Synchronous diagnostic analysis. Read-only, no job created.

**Request:**
```json
{ "sourceId": "uuid" }
```

**Response:** `200 OK`
```json
{
  "report": {
    "metadata": { "codec": "pcm_s24le", "sampleRate": 48000, ... },
    "loudness": {
      "integratedLufs": -14.2,
      "truePeakDbtp": -1.5,
      "loudnessRange": 9.1,
      "thresholdLufs": -24.3
    },
    "loudnessDynamic": {
      "momentary": { "min": -30, "max": -5, "mean": -18, ... },
      "shortTerm": { "min": -25, "max": -8, "mean": -16, ... }
    },
    "stats": { "peakLevelDb": -1.0, "rmsLevelDb": -18, "crestFactor": 12, ... },
    "bandEnergy": {
      "sub": -50, "bass": -20, "lowMid": -25, "midLow": -22,
      "mid": -20, "midHigh": -24, "presence": -28, "air": -35,
      "low": -22, "mid": -20, "high": -30
    },
    "correlation": { "mean": 0.7, "min": 0.5, "samples": 100 },
    "midSide": {
      "midDb": -20, "sideDb": -30, "sideToMidRatioDb": -10,
      "stereoWidth": 0, "monoCompatible": true
    },
    "distortion": { "indicators": [], "passed": true },
    "transients": { "transientCount": 10, "transientDensity": 0.1, ... },
    "silence": { "regions": [], "totalSeconds": 0, "count": 0 },
    "clipping": { "maxVolumeDb": -1.0, "atFullScale": false },
    "snrDb": 42,
    "classification": {
      "domain": "afrobeats",
      "confidence": 0.65,
      "reason": "balanced low-end with controlled dynamics",
      "alternatives": [{ "domain": "afropop", "confidence": 0.55 }],
      "uncertainty": 0.35
    },
    "defects": [],
    "strengths": ["Good signal-to-noise ratio.", ...],
    "risks": [],
    "recommendedChain": [ ... ]
  }
}
```

### POST /api/sonic/rmqi

Standalone RMQI quality scoring. Synchronous, read-only.

**Request:**
```json
{ "sourceId": "uuid" }
```

**Response:** `200 OK`
```json
{
  "sourceId": "uuid",
  "analysis": { ... },  // Full diagnostic report (same as /analyze)
  "rmqi": {
    "overallScore": 85.5,
    "overallConfidence": 0.82,
    "categories": {
      "fidelity": { "score": 92, "weight": 12, "measurements": { ... }, "confidence": 0.85 },
      "tonalBalance": { "score": 88, "weight": 12, ... },
      "dynamicIntegrity": { "score": 90, "weight": 10, ... },
      "loudness": { "score": 95, "weight": 10, ... },
      "clarity": { "score": 82, "weight": 10, ... },
      "stereoIntegrity": { "score": 90, "weight": 8, ... },
      "distortion": { "score": 100, "weight": 10, ... },
      "vocalQuality": { "score": 85, "weight": 8, ... },
      "translation": { "score": 88, "weight": 6, ... },
      "musicality": { "score": 87, "weight": 5, "note": "Rule-based estimate..." },
      "technicalCompliance": { "score": 100, "weight": 5, ... },
      "releaseReadiness": { "score": 100, "weight": 4, ... }
    },
    "warnings": [],
    "defects": [],
    "qcDecision": "PASS",
    "scoringModel": {
      "version": "1.0",
      "description": "RMQI v1.0 — evidence-backed quality assessment...",
      "categoryWeights": { ... },
      "limitations": [ ... ]
    },
    "assessedAt": "2026-12-18T20:00:00.000Z"
  }
}
```

### POST /api/sonic/master

Queue a mastering job. Async — returns job immediately.

**Request (legacy profile):**
```json
{
  "sourceId": "uuid",
  "config": {
    "profile": "afrobeats",
    "targetLufs": -14,
    "truePeakCeiling": -1.0,
    "tone": "warm",
    "dynamics": "punchy",
    "noiseReduction": "standard"
  }
}
```

**Request (delivery profile):**
```json
{
  "sourceId": "uuid",
  "delivery": "streaming_master",
  "profile": "afrobeats"
}
```

**Response:** `202 Accepted`
```json
{
  "job": {
    "id": "uuid",
    "kind": "SONIC_MASTER",
    "status": "AUDIO_QUEUED",
    "progress": 0,
    "message": "SONiC mastering queued"
  }
}
```

**Job result (when status = EXPORTED):**
```json
{
  "job": {
    "id": "uuid",
    "status": "EXPORTED",
    "progress": 100,
    "result": {
      "exportId": "uuid",
      "fileUrl": "/api/exports/{id}/file",
      "integratedLufs": -14.1,
      "truePeakDbtp": -1.2,
      "duration": 180.5,
      "report": {
        "engine": { "name": "SONiC", "version": "2.0", "rmqiVersion": "1.0" },
        "config": { ... },
        "deliveryProfile": { ... },
        "diagnosis": { ... },
        "chain": [ { "id": "denoise", "processor": "afftdn", "reason": "..." }, ... ],
        "master": {
          "path": "/private/path/master.wav",
          "metadata": { ... },
          "verification": { "integratedLufs": -14.1, "truePeakDbtp": -1.2 }
        },
        "distribution": { ... },
        "rmqi": { "overallScore": 85.5, "qcDecision": "PASS", ... },
        "qcPassed": true
      }
    }
  }
}
```

### POST /api/sonic/restore

Queue a restoration job. Async.

**Request:**
```json
{
  "sourceId": "uuid",
  "options": {
    "declip": true,
    "declick": true,
    "noiseReduction": "standard",
    "humHz": 50,
    "highpassHz": 80
  }
}
```

### POST /api/sonic/mix

Queue a multitrack mixing job. Async.

**Request:**
```json
{
  "tracks": [
    { "sourceId": "uuid1", "gainDb": 0, "pan": 0 },
    { "sourceId": "uuid2", "gainDb": -3, "pan": -0.5 }
  ],
  "config": { "profile": "music_streaming" }
}
```

### GET /api/jobs/{jobId}

Poll job status (shared with existing engine API).

### POST /api/jobs/{jobId}/cancel

Cancel an active job.

---

## Job States

```
AUDIO_QUEUED → ANALYSING_LOUDNESS → MASTERING → AUDIO_VALIDATING → EXPORTED
                                              ↓
                                           FAILED
                                              ↓
                                          CANCELLED
```

## Error Responses

| Status | Meaning |
|--------|---------|
| 400 | Invalid request body or parameters |
| 404 | Source, project, or job not found |
| 409 | Conflicting operation (e.g., job already active) |
| 413 | Upload exceeds size limit |
| 415 | Invalid audio format |
| 500 | Internal processing error |

## RADARMatrix Integration Checklist

- [ ] Authenticate to engine API (future: API keys or session tokens)
- [ ] Upload audio source via `/api/sonic/sources/upload`
- [ ] Optionally run `/api/sonic/analyze` for pre-processing diagnostics
- [ ] Optionally run `/api/sonic/rmqi` for quality baseline
- [ ] Queue mastering via `/api/sonic/master` with chosen profile/delivery
- [ ] Poll `/api/jobs/{jobId}` for status updates
- [ ] Retrieve result via `/api/exports/{exportId}/file`
- [ ] Access full engineering report in job result
- [ ] Handle errors and retries per job status

## Versioning

- **Engine version:** 2.0 (SONiC Professional)
- **RMQI version:** 1.0
- **API version:** Unversioned (additive only — no breaking changes)
- **Backward compatibility:** All existing routes preserved

## Security Notes

- Engine binds to loopback only — not directly exposed to internet
- All file paths are redacted from public API responses
- Source recordings are never modified (read-only access)
- No credentials in API responses or logs
- Future remote access requires authenticated control plane

## Changelog

### v2.0 (2026-12-18)
- Added RMQI scoring (`/api/sonic/rmqi`)
- Added delivery profiles support
- Added genre profiles (afrobeats, amapiano, etc.)
- Added momentary/short-term loudness measurement
- Added mid-side energy and stereo width analysis
- Added distortion and transient detection
- Enhanced genre classification with confidence scores
- Added `qcPassed` flag to mastering reports

### v1.0 (2026-12-18)
- Initial SONiC engine release
- Basic diagnostic analysis
- Adaptive mastering chain
- Restoration and mixing
- Podcast mastering profiles
