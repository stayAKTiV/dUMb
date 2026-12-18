# OpenCut local clipping preview

A local-only FastAPI backend implementing the dUMb web UI clipping job contract. Run from the repository root; it listens only on loopback by default:

```bash
python3 -m venv .venv-clipping
. .venv-clipping/bin/activate
python -m pip install -r services/clipping/requirements.txt
python3 -m uvicorn services.clipping.app:app --host 127.0.0.1 --port 8791
```

Health check: `GET http://127.0.0.1:8791/api/clipping/health`. The dUMb Vite development server proxies `/api/clipping` to this loopback service. Jobs are held in process memory, with temporary source/output files under `${OPENCUT_CLIPPING_TMP:-/tmp}/opencut-clipping/<uuid>`. Requests trigger cleanup of jobs older than two hours. The optional MediaPipe task model is downloaded lazily to `${XDG_CACHE_HOME:-~/.cache}/opencut/models/face_landmarker.task` and SHA-256 verified before use; it is never stored in this source tree. If model acquisition or face analysis fails, processing continues using a padded full-frame output and the clip reports a fallback reason.

Run unit/API tests with `python -m pytest services/clipping/tests -q`.

## Scope and limitations

This is a sandbox preview, not a production service: there is no durable job store, authentication, multi-user isolation, quota management, or distributed worker. Keep it bound to localhost. It supports public Google Drive shared-file links without credentials and direct URLs whose paths end in a video extension; redirect destinations are checked for public IP addresses. URL downloads are bounded to 250 MiB with request timeouts, and inputs are probed and limited to 90 minutes. A source shorter than the selected interval is returned as one shorter clip; a tiny trailing remainder after full clips is omitted. Segment boundaries follow source time; FFmpeg re-encodes H.264/AAC and synchronizes audio. Output frames are portrait 2160×3840, landscape 3840×2160, or square 2160×2160. Lower-resolution sources are upscaled to those dimensions; upscaling does not restore missing detail.

Face analysis runs on sampled, downscaled frames and aggregates all detected face bounds for conservative framing. It does **not** identify the active speaker/singer, diarize audio, track person identity over time, or detect full-body pose. If analysis is unavailable, detections do not cover enough samples, or the combined face bounds do not fit safely in the crop, the output uses padded full-frame framing. The model is loaded once per job and its shared cache initialization is synchronized. Model download requires network access; the service can still render without it.
