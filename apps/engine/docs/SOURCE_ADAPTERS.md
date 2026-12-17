# Source adapters (Build 04)

Every external media source enters the clipping engine through one adapter in
`src/sources.mjs` and is normalized into a common **media-source record**. All
source types feed the same analysis, candidate, tracking, rendering and export
pipeline — there is no separate music-video ingestion path.

## Normalized media-source record

| Field | Meaning |
| --- | --- |
| `provider` | `upload`, `youtube`, `vimeo`, `gdrive` |
| `sourceId` | Provider-stable identifier (video id, Drive file id) |
| `sourceUrl` | Canonical https URL of the source |
| `originalFilename` | Sanitized display filename |
| `duration`, `dimensions` | From provider metadata or FFprobe |
| `sizeBytes` | Declared or measured size |
| `availableQuality` | Per-quality list (label, width, height, sizeBytes) |
| `authorizationStatus` | `AUTHORIZED`, `AUTHORIZATION_REQUIRED`, `UPLOAD_FALLBACK_REQUIRED`, `DENIED` |
| `provenance` | Title, owner, resolution evidence, `resolvedAt` |
| `processingStatus` | `RESOLVED`, `READY`, `INGESTED` |
| `warnings` | Explicit statements of what did **not** happen (e.g. metadata resolved but no media retrieved) |

## Providers

### Direct upload
`POST /api/projects/:id/sources` streams the raw body straight to disk with the
configured limit enforced per chunk. For large files the web client uses
**chunked resumable upload sessions**:

1. `POST /api/projects/:id/upload-sessions` `{ name, sizeBytes }` opens a session.
2. `PATCH /api/upload-sessions/:id` appends a chunk; the client sends
   `x-upload-offset`. A mismatching offset answers `409` with
   `expectedOffset`, so an interrupted upload resumes instead of corrupting.
3. `GET /api/upload-sessions/:id` reports the received byte offset.
4. `POST /api/upload-sessions/:id/complete` FFprobe-validates the assembled
   file and creates the source. Sessions survive engine restarts.

Chunks are streamed to disk and never buffered whole in memory; the upload
limit is enforced while streaming.

### YouTube
Parses watch/shorts/youtu.be/music URLs and resolves oEmbed metadata
(title, author, thumbnail) without any API key. YouTube does not authorize
direct original-file downloads through this engine, so the adapter **never**
downloads media: it returns `UPLOAD_FALLBACK_REQUIRED` with a warning that
metadata resolution does not mean media retrieval. The operator imports an
authorized original file by upload.

### Vimeo
Parses numeric-video URLs. With a server-side `DUMB_VIMEO_ACCESS_TOKEN`
environment variable the adapter reads the official API, respects the
account's privacy/download permissions, and picks the best permitted
progressive MP4. Without a token (or when the account exposes no
downloadable file) it returns `AUTHORIZATION_REQUIRED` with a clear warning;
viewing permission alone never implies file access.

### Google Drive
Uses server-side OAuth2 refresh-token credentials
(`DUMB_GDRIVE_CLIENT_ID`, `DUMB_GDRIVE_CLIENT_SECRET`,
`DUMB_GDRIVE_REFRESH_TOKEN`). Access tokens are exchanged and cached in the
engine process only — never in client code or logs. The adapter validates the
MIME type is a video, streams `alt=media` to disk with range resume, and
enforces the same size limit as uploads.

## Security controls

- **URL validation**: https only; per-provider host allowlists; no embedded credentials.
- **SSRF protection**: every host (including every redirect hop) is resolved via DNS and rejected if it is a private, loopback, link-local or metadata address. Redirects are followed manually with a hard hop cap and revalidated per hop; media-CDN hosts are allowlisted separately.
- **Size enforcement**: declared size, `content-length`, and a streamed byte counter all bound the download; mismatches are rejected.
- **Credential handling**: provider tokens live in engine environment variables; the API never returns them.
- **Media validation**: downloaded files are validated by FFprobe before they become sources; filename extensions and MIME types are not trusted as proof of format.

## What is deliberately not implemented

- Bypassing YouTube download protections or DRM of any provider.
- Treating metadata-only resolution as a successful ingestion.
- Client-side OAuth tokens or secrets.
