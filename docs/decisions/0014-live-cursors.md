# ADR-0014 — Live cursors (T4.1) are a verification-only task, asserted via the editor collaborators API

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T4.1)
**Relates to:** ADR-0007 (verified tldraw 5.1 sync API), ADR-0011 (sync-store wiring), ADR-0012 (multiplayer convergence = verification-only; <200 ms defers to T6.3), ADR-0013 (reconnect/status), ADR-0005 (local identity)

## Context

T4.1 (Phase 4) requires AC-4.1: WHEN a user moves their pointer over a board THE SYSTEM SHALL broadcast
a live cursor (**position + display name + color**) to all OTHER users on that board.

As with T3.1/T3.2, this behaviour is **already provided end to end by code shipped earlier**, not new
app logic:

- `<BoardCanvas>` pushes this browser's `LocalIdentity` ({id,name,color}) into tldraw via
  `setUserPreferences` (components/BoardCanvas.tsx; the unit-level guarantee that name+color reach the
  user preferences is `tests/board/board-canvas.test.tsx` → "pushes this browser's local identity …").
- `useSync` derives presence from those user preferences via `createPresenceStateDerivation`,
  materialising an `instance_presence` record (`userId`, `userName`, `color`, `cursor {x,y,type}`) and
  broadcasting it through the authoritative `TLSocketRoom`, which relays presence to all sessions.
- `RoomRegistry.getOrCreateRoom` returns the SAME room per board id (ADR-0012), so two clients on one
  board share presence; each peer's tldraw renders the others' cursors automatically.
- Presence is **ephemeral** — `server/persistence` schedules saves on DOCUMENT changes only
  (CONVENTIONS §7), so cursors are never persisted and no server change is wanted.

Writing cursor code would duplicate the library and risk making the web app a second writer of canvas
state. The task is therefore **verification-first with no expected app/server delta**: prove AC-4.1 with
a failing two-context Playwright test, then make it green.

## Decision

### 1. T4.1 ships as a Playwright-only proof; zero app/server code change
The deliverable is `e2e/presence-cursors.spec.ts` — two real `browser.newContext()` clients on one
board id, reusing the multiplayer harness (create via `POST /api/boards`; `afterEach` DELETEs each id —
never reset the shared DB; `openBoard` waits `.tl-canvas` + `__boardEditor`). Cursor broadcast/render is
realtime + ws + a live canvas, which Vitest/happy-dom cannot exercise (CONVENTIONS §5), so it lives only
in the e2e lane. Confirmed a **genuine gate**: temporarily breaking room sharing in
`RoomRegistry.getOrCreateRoom` (a distinct room per connect) made the mover never see its peer and the
spec failed at `waitForCollaborator`; the change was reverted, leaving `server/rooms.ts` byte-identical.

### 2. Assert through the editor collaborators API, not the cursor DOM
We read peers back through the public editor API
`window.__boardEditor.getCollaboratorsOnCurrentPage()`, which returns the OTHER users'
`InstancePresence` records — each exposing `userId`, `userName`, `color` (#hex), and `cursor {x,y}`
(verified live in `@tldraw/editor/.../CollaboratorsManager.mjs`; the query already excludes self via
`userId neq`, so a collaborator is necessarily a peer). We deliberately do **not** assert on tldraw's
rendered cursor DOM (`.tl-cursor*` / `.tl-collaborator`): those classes are undocumented and shift
between tldraw versions (CLAUDE.md warns the APIs evolve), whereas the editor API is the stable contract
— the same `window.__boardEditor` seam every other spec uses.

### 3. Identity is SEEDED deterministically so name+color can be pinned exactly
AC-4.1 names *display name + color*, so a position-only check is insufficient. Without seeding, each
context gets a random `Anon-xxxx` + random palette color, so the peer-side name/color assertion can't
pin exact values. Each context seeds `localStorage['board:identity:v1']` to a known, distinct
`{id,name,color}` (color from `IDENTITY_COLORS`, id a valid 21-char value so `identitySchema` accepts
it) via `addInitScript` BEFORE `goto` — so the presence it broadcasts carries the exact seeded name +
color, and the peer assertion checks them verbatim.

### 4. Two source-verified tldraw facts make the gate real (and were otherwise silent false-greens)
Both were discovered by reading the installed tldraw source and are encoded in the spec:
- **A client broadcasts its cursor only while it HAS collaborators.** `InputsManager.updateFromEvent`
  writes the broadcast `pointer` record (the source of `cursor`) only when `getCollaborators().length >
  0`. So the mover must already SEE its peer before moving, else the move is dropped and the broadcast
  cursor stays at its `{0,0}` default. The spec therefore `waitForCollaborator(...)` before moving the
  pointer, and asserts the peer's received cursor is NON-default — a broken broadcast can't pass on the
  default `{0,0}`.
- **The presence `userId` is `user:`-prefixed** over the raw identity id (it is the TLUser id). The spec
  matches peers on the prefixed id so the assertion pins the exact seeded identity.

### 5. Position is asserted by CONVERGENCE to the mover's broadcast value, not a captured screen point
The cursor `x/y` is page-space. Comparing the peer's value to a captured screen coordinate is fragile
(camera/zoom dependent) and a one-shot read can be taken mid-propagation (peer still holds an older
value) — observed as a transient page-point mismatch. The spec instead reads the mover's OWN live
broadcast `pointer` record and **polls until the peer's received cursor equals it exactly**. This is an
exact-position proof with no camera math and no flake; it fails for a broken, dropped, scaled, or stale
broadcast.

### 6. The literal cursor-rate / <200 ms budget defers to Phase 6 T6.3
Consistent with ADR-0012, we assert CORRECTNESS ("the peer sees a cursor with the right name + color +
position"), never the literal <200 ms / 60Hz cursor-rate NFR-1 budget — a hard latency bound is CI-flaky
under `next dev` + single-worker Playwright and would measure the harness, not the product. The rate
budget is verified at hardening time (T6.3).

### 7. `DATABASE_URL` must be set; do not work around it
As in ADR-0012, the e2e sync server only creates a shared room with `DATABASE_URL` set (the Playwright
sync `webServer` loads `.env.local`; `docker compose up -d db` first). A missing `DATABASE_URL` is
surfaced, never worked around (CLAUDE.md golden rule 5).

## Consequences

- **Scope held:** cursors ONLY. No presence list / join-leave (AC-4.2 = T4.2) and no peer selection
  bounds (AC-4.3 = T4.3); presence is NOT persisted (CONVENTIONS §7). `<BoardCanvas>`, `server/rooms.ts`,
  `server/persistence.ts`, and `lib/identity.ts` are unchanged.
- **Gates:** `npm run verify` stays green (169 pass / 23 DB-gated-skip) — unchanged, since no `verify`-lane
  code moved; the regression-guard `board-canvas.test.tsx` "pushes this browser's local identity" case
  (the unit guarantee that name+color reach `setUserPreferences`/presence) is among the passing tests.
  The real gate is `npm run test:e2e`: 27 pass (the new presence-cursors case + the prior 26).
- **Deferred:** the literal NFR-1 cursor-rate / <200 ms measurement is Phase 6 T6.3.
- **Known log noise (benign):** as in ADR-0011/0012, deleting a board in `afterEach` while its room is
  still warm logs one swallowed FK-violation save error — the logged-not-thrown robustness path, not a
  test failure.
