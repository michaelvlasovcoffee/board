# ADR-0012 — Multi-client convergence (T3.1) is a verification-only task; the literal <200 ms latency budget defers to Phase 6

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T3.1)
**Relates to:** ADR-0007 (verified tldraw 5.1 sync API), ADR-0011 (sync-store wiring, eviction-as-restart)

## Context

T3.1 (Phase 3) requires that, with two clients on the same board, a shape created/modified by user A
appears for user B (AC-3.1) and that concurrent edits converge to one consistent state with no lost
updates and no manual conflict resolution (AC-3.2).

These behaviours are **already provided by the code shipped in Phase 2**, not new app logic:

- The authoritative document, the merge of each client's diffs, and the rebroadcast to all sessions are
  owned by `TLSocketRoom` (the verified tldraw 5.1 sync server primitive — ADR-0007). The web app never
  merges or broadcasts; it only sends/receives diffs over the `useSync` store (ADR-0011 §1).
- `RoomRegistry.getOrCreateRoom(boardId)` returns the **same** room per board id (it caches the creation
  promise — `server/rooms.ts`), so two sockets opening one board id share one authoritative room.
- T2.4 wired `<BoardCanvas>` to `useSync` against that server and fixed the two handshake races that
  would otherwise leave a second client stuck in `loading` (ADR-0011 §3 sessionId reuse, §4 await-room-
  before-upgrade). So a second concurrent connect is already safe.

Writing new broadcast/merge code would duplicate `TLSocketRoom` and risk making the web app a second
writer of canvas state (CONVENTIONS §7). The task is therefore **verification-first with no expected
app/server delta**: prove the AC with a failing two-context Playwright test, then make it green.

## Decision

### 1. T3.1 ships as a Playwright-only proof; zero app/server code change
The deliverable is `e2e/multiplayer.spec.ts` — two real `browser.newContext()` clients (Alice, Bob) on
one board id, driven through the public tldraw editor (`window.__boardEditor`), reusing the helper shape
of `e2e/board-persistence.spec.ts` (create board via `POST /api/boards`, `afterEach` DELETEs each id —
never reset the shared DB; `openBoard` waits `.tl-canvas` + `__boardEditor` with a 15 s budget so each
context finishes its own handshake before editing). The behaviour is realtime + ws, which Vitest/
happy-dom cannot exercise (CONVENTIONS §5), so it lives only in the e2e lane.

The test was confirmed to be a **genuine gate**: temporarily breaking room sharing in
`RoomRegistry.getOrCreateRoom` (so each connect gets a distinct room) makes all three cases fail; the
change was reverted, leaving `server/rooms.ts` byte-identical to HEAD.

### 2. AC-3.1 is gated on "appears", not on the literal <200 ms latency budget
The ROADMAP Phase 3 exit gate phrases AC-3.1 as "A's shape appears for B < 200 ms". The **correctness**
property is *propagation* (it appears); the *200 ms* figure is the NFR-1 latency budget. Hard-coding a
200 ms pass/fail assertion is CI-flaky under `next dev` + single-worker Playwright (cold compiles, a
shared web server) and would measure the harness, not the product. So AC-3.1 is asserted with
`expect.poll` and a generous timeout (10 s) — propagation must occur, not occur within 200 ms. The
literal latency budget is verified separately in **Phase 6 T6.3 (perf sanity vs NFR-1/2)**, consistent
with ADR-0007's note that the sync API meets latency by design and is measured at hardening time.

### 3. Convergence is asserted by comparing the full shape SET in BOTH contexts, never one snapshot read
Eventual consistency means a single read right after a concurrent edit can catch mid-flight state. Each
convergence assertion **polls until both contexts report the same sorted shape-id array** (no lost
updates) rather than reading once. Two sub-cases:
- **Distinct shapes:** Alice and Bob each create a shape concurrently (`Promise.all`, diffs crossing on
  the wire); both contexts must converge to the same 2-element set.
- **Same shape:** both modify the *same* record's `x` concurrently to different values; both contexts
  must converge to one identical `x`, and that value must be one of the two writes (the server picked a
  deterministic winner — it did not invent or lose state, no split-brain, no crash).

### 4. `DATABASE_URL` must be set; do not work around it
The e2e sync server only creates/cold-loads a (shared) room with `DATABASE_URL` set (ADR-0011), and a
shared room is the whole point of multiplayer. The Playwright sync `webServer` loads `.env.local`; CI's
`verify-db` job provides Postgres; `docker compose up -d db` runs locally first. A missing `DATABASE_URL`
is surfaced, never worked around (CLAUDE.md golden rule 5).

## Consequences

- **Scope held:** no presence/live cursors (Phase 4) and no reconnect/"reconnecting" UI (T3.2) — strictly
  AC-3.1 + AC-3.2. `server/rooms.ts`, `server/sync-server.ts`, and `<BoardCanvas>` are unchanged.
- **Gates:** `npm run verify` stays green (162 pass / 23 DB-gated-skip) — unchanged, since no `verify`-lane
  code moved. The real gate is `npm run test:e2e`: 23 pass (the 3 new multiplayer cases + the prior 20).
  Regression specs `e2e/board-canvas.spec.ts`, `e2e/board-persistence.spec.ts`, `e2e/sync-server.spec.ts`
  stay green.
- **Deferred:** the literal NFR-1 <200 ms latency measurement is Phase 6 T6.3.
- **Known log noise (benign):** as in ADR-0011 §"log noise", deleting a board in `afterEach` while its
  room is still warm logs one swallowed FK-violation save error — the logged-not-thrown robustness path,
  not a test failure.
