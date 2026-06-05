# ADR-0001 — Realtime collaboration architecture

**Status:** Accepted · **Date:** 2026-06-05 · **Deciders:** project owner + research

## Context

Board is a Miro-like whiteboard whose core is **low-latency, conflict-free multiplayer with
durable persistence** on a **Next.js + TypeScript + PostgreSQL** stack, built **autonomously by a
single AI agent** as a focused MVP. Deep research (24 sources, adversarially verified) established:

1. **All** mature CRDT/sync whiteboard backends are *server-authoritative* and need **one
   persistent process per room** — incompatible with stateless Vercel Functions, which terminate
   after responding. ([Vercel KB](https://vercel.com/kb/guide/do-vercel-serverless-functions-support-websocket-connections),
   [Ably](https://ably.com/topic/ai-stack/websockets-on-vercel-why-serverless-functions-cant-host-them))
2. Postgres persistence support differs sharply by engine (see Alternatives).
3. Priority is **single-agent implementability** for a reliable MVP (not maximal novelty).

## Decision

Use the **tldraw SDK** for the canvas **and** its first-party **self-hosted sync** (`@tldraw/sync` +
`@tldraw/sync-core`, a persistent `TLSocketRoom` per board), with a **thin Postgres persistence
adapter** storing each board's `RoomSnapshot` as **`jsonb`**. Deploy as **two processes**: the
Next.js web app + a long-lived sync server, sharing one Postgres DB and one codebase.

## Alternatives considered

| Option | Postgres fit | UI | Single-agent risk | Verdict |
| --- | --- | --- | --- | --- |
| **tldraw + tldraw sync** (chosen) | bring-your-own snapshot (jsonb) — ~40 lines | **free, polished** | **low** (one ecosystem, official, version-matched) | ✅ |
| tldraw + **Yjs + Hocuspocus** | **native** binary `bytea` via Database extension (2 callbacks) | free | medium — needs a tldraw↔Yjs binding (community, version risk) | Plan B |
| **y-sweet** (Yjs) | ❌ S3/filesystem only | free | low wiring, but **wrong datastore** | ✗ (no Postgres) |
| **Custom canvas + Yjs** | native (Hocuspocus) | **build from scratch** | **high** | ✗ for a focused MVP |
| Liveblocks / PartyKit / Convex | managed (3rd-party) | varies | low, but external dependency + not Postgres-native | ✗ (out of stack) |

Research's *pure-CRDT* pick for Postgres was **Yjs + Hocuspocus** (native binary persistence,
[Hocuspocus DB extension](https://tiptap.dev/docs/hocuspocus/server/extensions/database)). We
diverge because the research evaluated *backends in isolation*; for a **whiteboard**, the canvas is
tldraw, and tldraw's **own** sync is the lowest-integration-risk path to working multiplayer. The
research itself listed "ease of single-agent implementation" as an open question — this ADR answers
it for our priorities. tldraw can persist to Postgres (bring-your-own), so we lose nothing required.

## Consequences

- **Positive:** entire whiteboard UI (shapes, sticky notes, infinite canvas, undo/redo, selection,
  zoom) is provided; one official ecosystem; the only custom code is a small jsonb load/save adapter;
  presence/cursors come from tldraw sync.
- **Negative / accepted:** a **persistent sync server is mandatory** (cannot live on Vercel Functions)
  → split deployment (web → Vercel; sync → Railway/Render/Fly/Durable Objects; db → Neon/Supabase).
  MVP sharing is **capability-URL** (unguessable id) with no accounts — a known limitation.
- **Reversibility:** if tldraw sync proves limiting, **Plan B (Yjs + Hocuspocus, `bytea`)** is the
  documented fallback; the persistence adapter and the canvas component are the seams that would change.
- **Verify-before-build:** tldraw sync APIs evolve — confirm against <https://tldraw.dev/docs/sync>
  at implementation time (ROADMAP Phase 3).
