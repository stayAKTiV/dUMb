# PR Dependency Matrix

**Date:** 2026-12-18
**Repository:** stayAKTiV/dUMb

---

## Branch Ancestry

```
main (37a7923)
  │
  ├── PR #1: feature/intelligent-clipping-engine (6 commits ahead of d6cad65)
  │     merge base with main: d6cad65
  │     head: 505af3b
  │     status: INTEGRATED → integration branch commit 360b946
  │
  │     └── PR #2: feature/visual-intelligence-core (16 commits ahead of d6cad65)
  │           merge base with PR #1: ba5f8c6 (NOT PR #1 head!)
  │           head: 9147b02
  │           status: INTEGRATED → integration branch commit 862dd4f
  │           ⚠ Branched from PR #1 commit ba5f8c6, missing c33529c + 505af3b
  │
  │           ├── PR #4: vibe/build02-1-character-lock (MERGED into PR #2)
  │           │     status: INCLUDED via PR #2 merge
  │           │
  │           ├── PR #3: feature/podcast-audio-mastering (29 commits ahead of d6cad65)
  │           │     merge base with PR #2: 9147b02 (= PR #2 head, clean ancestry)
  │           │     head: cc49c06
  │           │     status: INTEGRATED → integration branch commit ab1f1be
  │           │
  │           │     └── PR #6: feat/sonic-audio-engineering (34 commits ahead of d6cad65)
  │           │           merge base with PR #3: cc49c06 (= PR #3 head, clean ancestry)
  │           │           head: df8ce9a
  │           │           status: INTEGRATED → integration branch commit deb00fe
  │           │
  │           └── PR #5: vibe/build04-multisource-clips (22 commits ahead of d6cad65)
  │                 merge base with PR #2: 9147b02 (= PR #2 head)
  │                 head: 2de9e2a
  │                 status: INTEGRATED → integration branch commit 2744993
  │                 ⚠ PARALLEL to PR #3/#6 — both modify shared engine files
```

## PR Details

| PR | Title | Head Branch | Base Branch | State | Mergeable | Disposition |
|----|-------|-------------|-------------|-------|-----------|-------------|
| #1 | Intelligent Clipping Engine | `feature/intelligent-clipping-engine` | `main` | OPEN | CONFLICTING | Integrated via commit `360b946` |
| #2 | Visual Intelligence Core | `feature/visual-intelligence-core` | `feature/intelligent-clipping-engine` | OPEN | CONFLICTING | Integrated via commit `862dd4f` |
| #3 | Podcast Audio Mastering | `feature/podcast-audio-mastering` | `feature/visual-intelligence-core` | OPEN | MERGEABLE | Integrated via commit `ab1f1be` |
| #4 | Character Lock | `vibe/build02-1-character-lock` | `feature/visual-intelligence-core` | MERGED | — | Included via PR #2 |
| #5 | Multi-source Music Video Clipping | `vibe/build04-multisource-clips` | `feature/visual-intelligence-core` | DRAFT | MERGEABLE | Integrated via commit `2744993` |
| #6 | RADAR SONiC Engine | `feat/sonic-audio-engineering` | `feature/podcast-audio-mastering` | OPEN | MERGEABLE | Integrated via commit `deb00fe` |

## Critical Finding: Broken Ancestry

**PR #2 is NOT a descendant of PR #1's head.** PR #2 branched from PR #1 commit `ba5f8c6`, but PR #1 continued with 2 more commits:
- `c33529c` — TF.js vision implementation (replaced by PR #2)
- `505af3b` — CI model path fix (superseded by PR #2's CI changes)

This caused merge conflicts when integrating PR #2. Resolution: accepted PR #2's vision implementation as the replacement for PR #1's TF.js approach.

## Integration Branch Commit Graph

```
2744993 (HEAD) merge: PR #5 Multi-source
     │
deb00fe merge: PR #6 SONiC (clean)
     │
ab1f1be merge: PR #3 Audio Mastering
     │
862dd4f merge: PR #2 Visual Intelligence
     │
360b946 merge: PR #1 Clipping Engine
     │
89116a7 docs: Master Project Audit
     │
37a7923 main HEAD (baseline)
```
