# Podcast Audio Mastering (Build 03)

Status: implemented post-production mastering for already-imported sources. Nothing is deployed, published, or auto-uploaded.

## What it does

`src/audio.mjs` adds a real, local, FFmpeg-based mastering chain for podcast recordings. It is an extension of the Intelligent Clipping Engine (Build 01) and the vision pipeline (Build 02); nothing in those builds was replaced.

Processing stages, in order:

1. **Audio-stream detection** — FFprobe inspects the actual file content and reports every audio stream (codec, sample rate, channels, layout, duration, bitrate). A filename or browser MIME type is never accepted as proof of audio.
2. **Voice processing chain** — 70 Hz high-pass (rumble), −2 dB low shelf at 140 Hz (boom), +1.5 dB presence bell at 3 kHz, and a 2.5:1 feed-forward compressor (−18 dB threshold, 15 ms attack, 220 ms release, +2 dB makeup).
3. **Two-pass EBU R128 loudness normalization** — the first pass measures integrated loudness, true peak, LRA and threshold of the *voice-processed* signal (so the measurements match exactly what the normalizer will see); the second pass applies `loudnorm` with those measured values in linear mode.
4. **True-peak limiting** — `alimiter` caps the output at the configured dBTP ceiling.
5. **Renders** — a 48 kHz / 24-bit PCM WAV master (`pcm_s24le`) and a 48 kHz 192 kbps MP3 distribution copy (`libmp3lame`, ID3v2.3).
6. **Validation** — every output is probed again (codec, sample rate, bit depth, channel count, duration), fully decoded once to prove readability, and re-measured with a fresh EBU R128 pass. A master is only recorded as exported when the measured integrated loudness is within ±1 LU of the target and the measured true peak is within +0.5 dB of the ceiling.

Outputs are always written to fresh, engine-managed paths under the project's export directory. The source recording is opened read-only and is never overwritten; mastering refuses any output path identical to the source path.

## Mastering profiles

| Profile | Integrated loudness | True-peak ceiling | Loudness range |
| --- | --- | --- | --- |
| `stereo` | −16 LUFS | −1.5 dBTP | 11 LU |
| `mono`   | −19 LUFS | −1.5 dBTP | 11 LU |

`POST /api/sources/:sourceId/master-audio` picks `mono` automatically when the source's primary audio stream has one channel, otherwise `stereo`. Callers may override the profile or any single number per request:

- `targetLufs` — −30 … −10 (default from the profile)
- `truePeakCeiling` — −9 … 0 dBTP
- `loudnessRange` — 1 … 25 LU

Out-of-range or non-numeric values are rejected with HTTP 400; nothing is processed.

## Hardware adapter interface

`src/hardware.mjs` defines the seam for later live capture hardware integration (the "MUT" equipment model is deliberately not assumed):

```js
class AudioHardwareAdapter {           // interface — cannot be instantiated directly
  async listDevices()                  // [{ id, label, ...device facts }]
  async probeDevice(deviceId)          // device capabilities/health
  async openCaptureStream(deviceId, options)  // returns a capture stream
  describe()                           // { id, label, capabilities }
}

registerHardwareAdapter(adapter, { isDefault })
getHardwareAdapter(id?)
listHardwareAdapters()
```

`NullAudioHardwareAdapter` is the only built-in adapter; it reports `capture: false` and rejects capture calls. A future recorder-specific adapter extends `AudioHardwareAdapter` and is registered without touching the mastering pipeline: mastering already takes any file path, so a capture adapter only has to deliver a recording file.

## API contract

All routes are served by the same loopback-only engine as the clipping API. Jobs are persistent, expose FFmpeg timestamp progress, can be cancelled via `POST /api/jobs/:jobId/cancel`, and are marked failed if the engine restarts mid-run.

### `POST /api/sources/:sourceId/master-audio`

Request body (all fields optional): `{ "profile": "stereo" | "mono", "targetLufs": -16, "truePeakCeiling": -1.5, "loudnessRange": 11 }`.

- `202` — `{ "job": { id, kind: "AUDIO_MASTER", status: "AUDIO_QUEUED", ... } }`. A repeat request while a master is already queued/running returns the existing job (`202`).
- `400` — invalid profile or out-of-range option.
- `404` — unknown source.
- `422` — job fails with `This source contains no audio stream to master.` when FFprobe finds no audio.

Job states: `AUDIO_QUEUED → ANALYSING_LOUDNESS → MASTERING → AUDIO_VALIDATING → EXPORTED`, with `FAILED`/`CANCELLED` terminal states and failed jobs retryable.

### `GET /api/jobs/:jobId`

Existing job endpoint; `AUDIO_MASTER` jobs report `progress` (0–100), `message`, and on success a `result` with `exportId`, `masterUrl`, `distributionUrl`, `integratedLufs`, `truePeakDbtp`, `loudnessRange`, `duration`.

### `GET /api/audio-exports/:exportId/master`

Streams the 48 kHz/24-bit WAV master (`audio/wav`), byte ranges supported.

### `GET /api/audio-exports/:exportId/distribution`

Streams the MP3 distribution copy (`audio/mpeg`), byte ranges supported.

Audio exports are project-scoped records stored in `project.exports` with `kind: "AUDIO_MASTER"`. Their public JSON carries loudness measurements (input, master, distribution), format facts (`sampleRate`, `bitDepth`, `channels`, `sizeBytes`, `distributionSizeBytes`) and download URLs — never filesystem paths. `publicProject()` strips both private file paths, matching the Build 01 rule for video exports.

## Mobile control interface

Clip Studio gained a "04 / Podcast mastering" panel: output profile selection (auto/stereo/mono), a `MASTER PODCAST AUDIO` action, live job progress with cancellation, mastering completion status, verified loudness/true-peak/LRA/format metadata, WAV and MP3 download buttons, and the project-wide audio export history. The panel follows the existing mobile breakpoints (single-column stack, ≥40 px touch targets at ≤600 px).

## Post-production mastering vs. real-time processing

This build masters **existing recordings after the fact** (post-production). It is not a real-time microphone processor. Real-time monitoring/processing (live LUFS metering, live limiting during capture, hardware cue feeds) is deliberately not implemented: the hardware adapter interface above is the only preparation made. A future real-time path must add its own latency budget, buffer management, and device-specific adapters; none of the mastering filters here are tuned or safe for live low-latency use.

## Tests

```sh
cd apps/engine
node --test test/audio.test.mjs   # mastering suite
node --test                       # whole engine suite
```

`test/audio.test.mjs` covers: mastering profile targets, config validation, FFprobe stream detection (stereo fixture and a video-only fixture), EBU R128 measurement of a real file, full synthetic mastering (WAV bit depth/sample rate/codec, MP3 codec, duration preservation, loudness/true-peak verification, source immutability via hash), rejection of audio-less and missing input, the hardware adapter contract, and the API path end to end (job lifecycle, export record without private paths, WAV/MP3 downloads with correct content types, 404s, failure job for a silent source, cancellation, and restart recovery). Tests skip with a clear reason only when `ffmpeg`/`ffprobe` are not on `PATH`.

## Known limitations

- The mastering chain is a fixed, defensible podcast preset; per-band parametric EQ, de-essing, noise reduction and multiband dynamics are not implemented.
- `loudnorm` linear mode cannot reach the target when the source's LRA exceeds the configured range; FFmpeg then falls back to dynamic mode internally, which is still verified by the output measurement but may sound more processed.
- MP3 encoder delay/padding can shift measured duration by tens of milliseconds; validation tolerance is max(0.5 s, 2 %).
- Mastering runs one job per source at a time; queueing beyond the active job is deduplicated, not batched.
- The hardware adapter interface is unimplemented by design: no capture backend ships in this build.
