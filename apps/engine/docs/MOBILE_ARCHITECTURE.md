# Mobile and Processing Architecture Assessment (Build 02)

Status: assessment only. Nothing was deployed, exposed, or configured in this milestone.

## Current architecture

- Engine: Node.js 22 + system FFmpeg/FFprobe, local JSON persistence, loopback-only HTTP (127.0.0.1/::1/localhost enforced).
- UI: React SPA served separately; it reaches the engine over HTTP on the same machine.
- Consequence: an iPhone can render the responsive UI but cannot execute the Node/FFmpeg backend. Responsiveness alone does not make the operator workflow mobile-capable.

## Smallest viable architecture for phone operation (recommended, not built here)

1. Phone: the existing React UI running in the browser (optionally installed as a PWA).
2. Secure remote processing worker: one small VM or container running this same engine + FFmpeg behind authenticated HTTPS (reverse proxy with authN/authZ), with object storage for sources and exports and a job queue. No new processing code is required; the engine is already job-based.
3. Browser-side lightweight analysis: thumbnail/metadata previews could run with a wasm FFmpeg build, but real model inference should stay server-side to protect phone battery and memory.
4. Remote job status and export retrieval: the existing REST job model (queue, progress, cancel, export download) maps directly; only the base URL and transport security change.

Estimated shape: 1 worker service, 1 storage bucket, 1 authenticated gateway. Deliberately not deployed here.

## Processing-provider interface (documented, not wired)

The engine's job runners already take explicit inputs and write results through the project store. A future provider seam is:

    interface ProcessingProvider {
      analyze(source): AnalysisResult
      detectPeople(source): VisionDetection
      trackFollow(source, window, subject): VisionTrack
      render(source, candidate, cropPlan, aspect): RenderedExport
    }

- LocalProcessingProvider: the current in-process implementation (default).
- RemoteProcessingProvider: the same contract over authenticated HTTPS with signed uploads/downloads.

Adopting it later means dispatching inside the server route handlers; detection, tracking, crop planning and the store schema do not change.

## Security constraints honored in this milestone

- The engine still binds loopback only; it was not exposed to the internet.
- No Cloudflare, DNS, storage, credentials, or paid infrastructure were configured.
- Any future remote worker must add authentication, TLS, per-user isolation, quotas, temp-file cleanup, and rights enforcement before exposure. Rights/provenance records remain authoritative for human review.
