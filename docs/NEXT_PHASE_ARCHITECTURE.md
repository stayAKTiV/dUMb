# Next Phase Architecture

**Date:** 2026-12-18
**Status:** Design proposal — NOT implemented

---

## Current State

The integration branch consolidates 6 PRs into one codebase:
- Clipping engine (FFmpeg-based)
- Visual intelligence (@vladmandic/human)
- Audio mastering (EBU R128)
- SONiC audio engineering
- Multi-source ingestion
- ZIP export

All engines operate independently. No shared session model. No orchestration.

## Target Architecture

### System Context

```
┌─────────────────┐     HTTPS      ┌──────────────────┐
│   RADARSite     │◄──────────────►│  dUMb Control    │
│   (Next.js)     │                │  Plane API       │
└─────────────────┘                │  (Cloudflare)    │
                                   └────────┬─────────┘
                                            │
                              ┌─────────────┼─────────────┐
                              │             │             │
                     ┌────────▼────────┐ ┌──▼──────────┐ ┌▼──────────────┐
                     │  Session        │ │  Job        │ │  Asset        │
                     │  Manager        │ │  Orchestrator│ │  Manifest     │
                     │  (PostgreSQL)   │ │  (Queue)     │ │  (R2/S3)      │
                     └─────────────────┘ └─────────────┘ └───────────────┘
                              │             │             │
                              └─────────────┼─────────────┘
                                            │
                              ┌─────────────▼──────────────┐
                              │   Processing Workers       │
                              │   (Studio workstation /    │
                              │    local machine)          │
                              │                            │
                              │  ┌──────────────────────┐  │
                              │  │ Clipping Engine      │  │
                              │  │ SONiC Audio Engine   │  │
                              │  │ KEYNOTE Generator    │  │
                              │  │ OBS Controller       │  │
                              │  │ Speech Intelligence  │  │
                              │  └──────────────────────┘  │
                              └────────────────────────────┘
```

### Core Modules (Priority Order)

| # | Module | Priority | Status |
|---|--------|----------|--------|
| 1 | Podcast Session Manager | P0 | NOT_IMPLEMENTED |
| 2 | Job Orchestration | P0 | NOT_IMPLEMENTED |
| 3 | Authentication & RBAC | P0 | NOT_IMPLEMENTED |
| 4 | OBS WebSocket Integration | P1 | NOT_IMPLEMENTED |
| 5 | Speech-to-Text & Diarisation | P1 | NOT_IMPLEMENTED |
| 6 | SONiC KEYNOTE | P1 | NOT_IMPLEMENTED |
| 7 | RSS Distribution | P2 | NOT_IMPLEMENTED |
| 8 | Social Platform Adapters | P2 | NOT_IMPLEMENTED |
| 9 | Publishing Scheduler | P2 | NOT_IMPLEMENTED |
| 10 | Analytics | P3 | NOT_IMPLEMENTED |
| 11 | RADARSite Live Contract | P1 | NOT_IMPLEMENTED |

### Canonical Episode Model

```
Episode
├── id (UUID) — canonical identity shared by all engines
├── title, description
├── hostIdentity
├── status: DRAFT → PREPARING → READY → RECORDING → LIVE →
│           PROCESSING → REVIEW → APPROVED → SCHEDULED →
│           PUBLISHED → ARCHIVED
├── participants[] (max 4: host + up to 3 guests)
│   ├── id, name, role (host/co-host/guest/artist)
│   ├── microphoneAssignment
│   └── cameraAssignment
├── recordingConfig
├── obsConfig
├── spacesMetadata
├── audioProcessingConfig
├── keynoteConfig
├── distributionConfig
├── assetManifest[]
├── transcript
├── clipReferences[]
├── editorialDecisions[]
├── publishingCalendar[]
├── approvalHistory[]
├── externalPublicationIds{}
└── analyticsReferences[]
```

### Session States

```
DRAFT → PREPARING → READY → RECORDING → LIVE → PROCESSING →
REVIEW → APPROVED → SCHEDULED → PUBLISHED → ARCHIVED
                                    ↓
                                 FAILED
```

### API Versioning

Future API should use versioned routes:
- `/api/v1/sessions` — Session management
- `/api/v1/jobs` — Job orchestration
- `/api/v1/assets` — Asset management
- `/api/v1/publishing` — Distribution

Current routes (`/api/*`) should be migrated to `/api/v1/*` with backward compatibility.

## RADARSite Integration Contract

### Required Server States

| State | Meaning |
|-------|---------|
| `OFF_AIR` | No verified live session |
| `PREPARING` | Broadcast being prepared |
| `LIVE` | Verified public playback endpoint active |
| `RECONNECTING` | Verified interruption, reconnecting |
| `ENDED` | Broadcast ended |
| `ERROR` | Live service failure |

### Integration Requirements

1. **Live player permanently available** — displays OFF AIR when no live session
2. **Never autoplay archive in live station** — archive has separate playback
3. **Server-side session contract** — not hardcoded URLs
4. **No credential exposure** — no OBS keys, stream keys, private paths in client code
5. **Mock provider** until real public endpoint authorized

### Current RADARSite Issues

- `DimbPodcast.tsx` has hardcoded empty strings for live URLs
- No server-side session contract
- Transcript is placeholder text
- Guest profiles are "Not yet booked" placeholders

## Implementation Phases

### Phase 2 (Next): Foundation
1. Podcast Session Manager (shared episode model)
2. Job orchestration layer
3. Authentication and authorization
4. Persistent storage (PostgreSQL or SQLite)

### Phase 3: Audio & Vision
5. SONiC restoration improvements
6. Multitrack mixing
7. Anchor voice profile (awaiting ZIP from product owner)
8. Speech editing with EDL
9. SONiC KEYNOTE (awaiting reference instrumental)

### Phase 4: Live Production
10. OBS provisioning and WebSocket control
11. Participant layouts (solo, duo, trio, quad)
12. Scene provisioning
13. Live director (active speaker tracking)

### Phase 5: Intelligence
14. Speech-to-text and diarisation
15. Highlight candidate discovery
16. Editorial scoring (FLAGSHIP/TREND/DISCOVERY/COMMENTITY/TEASER)

### Phase 6-9: Distribution
17. Twitter/X Spaces bridge
18. Self-hosted RSS (Castopod evaluation)
19. Social platform adapters
20. Publishing scheduler
21. Analytics

### Phase 10-11: Integration & Handover
22. RADARSite live station contract
23. End-to-end testing
24. Production handover

## Deferred Pending Input

| Item | Blocker |
|------|---------|
| Anchor Voice Profile | Awaiting ZIP of host recordings |
| SONiC KEYNOTE | Awaiting reference instrumental |
| Final visual design | Awaiting design tokens from product owner |
| OBS integration | Awaiting workstation/hardware access |
| Platform APIs | Awaiting account credentials and permissions |
