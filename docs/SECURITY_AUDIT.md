# Security Audit

**Date:** 2026-12-18
**Status:** Initial assessment — authentication NOT implemented

---

## Critical Findings

### 1. No Authentication (CRITICAL)

All engine API routes (`/api/*`) have **zero authentication**. The only protection is:
- Loopback binding (`127.0.0.1:8788`)
- CORS origin allowlist

**Risk:** If the engine is ever exposed beyond loopback (e.g., via port forwarding, VPN, or misconfiguration), anyone with network access can:
- Create/read/delete projects
- Upload/download media
- Trigger processing jobs
- Access all stored data

**Required fix:** Add authentication before any remote exposure.

### 2. No Authorization (CRITICAL)

No role-based access control. No session ownership. No job ownership. No asset-level permissions.

**Required fix:** Implement RBAC with at minimum: operator (full access), viewer (read-only).

### 3. No Secret Management (HIGH)

No mechanism for storing OBS WebSocket credentials, platform API keys, or other secrets. Future integrations (OBS, Twitter/X, YouTube, etc.) will require credentials.

**Required fix:** Implement secure secret storage (environment variables with validation, or a secrets manager). Never commit secrets to source control.

### 4. No Audit Logging (MEDIUM)

No logging of who did what. No audit trail for publishing, deletion, or configuration changes.

**Required fix:** Add structured audit logging for sensitive operations.

### 5. SSRF Surface (MEDIUM)

PR #5 implements SSRF protection for Vimeo/Google Drive ingestion (DNS-based rejection, redirect caps). YouTube metadata endpoint should be reviewed.

**Status:** Partially mitigated. Verify all remote fetch paths.

### 6. Path Traversal (LOW)

PR #1 implements safe filename regex (`^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.mp4$`). Python sidecar uses similar guards.

**Status:** Adequate for current implementation. Verify all file-serving routes.

### 7. CORS (LOW)

Origin allowlist implemented. Default origins: `localhost:5173`, `127.0.0.1:5173`, `localhost:8788`, `127.0.0.1:8788`.

**Status:** Adequate for local development. Must be reconfigured for production.

### 8. Rate Limiting (MEDIUM)

No rate limiting on API routes. Could be abused if exposed.

**Required fix:** Add rate limiting before remote exposure.

### 9. Source Media Exposure (LOW)

PR #1 implements path redaction in public responses (strips `filePath` from API responses). Verify all routes follow this pattern.

**Status:** Implemented in `store.mjs` `publicProject()` and `publicSource()`.

### 10. Hardcoded URLs in RADARSite (MEDIUM)

`DimbPodcast.tsx` has hardcoded empty strings for live URLs. If populated with internal endpoints, could leak infrastructure details.

**Required fix:** Use server-side configuration, never hardcode internal URLs in client code.

## Deployment Assumptions

1. Engine runs on a trusted local machine or isolated workstation
2. No direct internet exposure of engine API
3. Web UI proxies API requests through a backend (future)
4. Cloudflare API (separate) handles public-facing routes

## Unresolved Vulnerabilities

| # | Vulnerability | Severity | Status |
|---|--------------|----------|--------|
| 1 | No authentication | CRITICAL | Unresolved — blocking remote deployment |
| 2 | No authorization | CRITICAL | Unresolved — blocking remote deployment |
| 3 | No secret management | HIGH | Unresolved |
| 4 | No audit logging | MEDIUM | Unresolved |
| 5 | No rate limiting | MEDIUM | Unresolved |

## Security Checklist for Remote Deployment

- [ ] Authentication (API keys, JWT, or session-based)
- [ ] Authorization (RBAC: operator/viewer roles)
- [ ] Secret management (encrypted storage or secrets manager)
- [ ] Audit logging
- [ ] Rate limiting
- [ ] TLS/HTTPS
- [ ] Input validation on all routes
- [ ] Source media access control (signed URLs or authenticated download)
- [ ] WebSocket security (if OBS integration added)
- [ ] Environment separation (dev/staging/prod)
