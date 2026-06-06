# ADR-0016 — Peer selection bounds (T4.3) are satisfied VERIFICATION-ONLY: tldraw broadcasts + renders them via the default `CollaboratorShapeIndicatorOverlayUtil`

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T4.3)
**Relates to:** ADR-0014 (live cursors; presence broadcast end to end, also verification-only), ADR-0015 (presence roster; reads broadcast presence), ADR-0013 (always-mounted `<Tldraw>`), ADR-0011 (sync-store wiring; sync server is the only writer), ADR-0012 (gate = correctness via `expect.poll`; hard latency budget defers to T6.3), ADR-0007 (tldraw sync API)

## Context

T4.3 (Phase 4) addresses AC-4.3 (FR-4, PRD §4): **WHEN a user has a selection THE SYSTEM MAY show
that selection's bounds to peers** (nice-to-have; not blocking).

The EARS verb is **MAY** — this is explicitly **non-blocking**. The question is whether any code is
needed to satisfy it. Per CLAUDE.md ("verify against the tldraw docs/source before Phase 3"), the
conclusion was checked against the **installed** tldraw build, not from memory.

## Decision

### 1. No app/server code — selection bounds are entirely library-provided

Verified live in `node_modules`:

1. **The presence record already carries the selection.**
   `@tldraw/tlschema/src/records/TLPresence.ts` defines `instance_presence` with
   `selectedShapeIds: TLShapeId[]` and `currentPageId: TLPageId`. The local editor populates these
   from its own selection/page.

2. **`useSync` broadcasts it** through the authoritative `TLSocketRoom`, which relays presence to
   every session on the room — the **same** presence broadcast path proven for cursors in T4.1
   (ADR-0014), shared because `RoomRegistry.getOrCreateRoom` returns the SAME room per board id.
   Presence stays **ephemeral**: `server/persistence` persists DOCUMENT changes only (CONVENTIONS §7),
   so there is **no server change** and the sync server stays the only writer of canvas state.

3. **tldraw renders peer selection bounds out of the box.**
   `node_modules/tldraw/.../overlays/CollaboratorShapeIndicatorOverlayUtil.mjs` reads
   `editor.getVisibleCollaboratorsOnCurrentPage().filter(p => p.selectedShapeIds.length > 0)` and
   strokes each peer's selected-shape indicators in that peer's presence `color`. It is the **first**
   entry in `defaultOverlayUtils` (`node_modules/tldraw/dist-esm/lib/defaultOverlayUtils.mjs`), and
   `<Tldraw>` merges `defaultOverlayUtils` into `overlayUtils` **by default**
   (`Tldraw.mjs`: `mergeArraysAndReplaceDefaults("type", _overlayUtils, defaultOverlayUtils)`).
   So on the existing `<Tldraw store={syncStore}>` in `components/BoardCanvas.tsx` the bounds render
   with **no config**. (Adding custom selection-bounds UI or any server change would invent scope —
   CLAUDE.md Golden Rule 1 — and risk regressing T4.1/T4.2.)

This makes T4.3 a **verification-only** task, exactly like T4.1 (ADR-0014) and T3.1/T3.2
(ADR-0012/0013): the deliverable is a single two-context Playwright gate; **T4.3's own delta** is
`e2e/presence-selection.spec.ts` only — it changes **zero** files under `app/`, `components/`,
`server/`, or `lib/`.

> **Note on the combined Phase-4 diff.** T4.3 lands in the same Phase-4 merge as T4.1 (ADR-0014,
> also verification-only) and T4.2 (ADR-0015), so the *cumulative* branch diff vs `main` also shows
> T4.2's deliverables — `components/PresenceList.tsx` (new) and the `<Tldraw>`-wraps-`<PresenceList>`
> edit in `components/BoardCanvas.tsx` (plus its `tests/board/board-canvas.test.tsx` regression).
> Those are **T4.2's** app/component changes, NOT T4.3's. The "zero app/component delta" claim in
> this ADR is scoped to T4.3's own commit; it is not a claim about the whole Phase-4 diff. (Phase 4's
> three tasks share one feature branch and one merge here, mirroring how Phase 3 landed; per ADR-0015
> the roster is the only app code Phase 4 adds.)

### 2. The assertion seam is the public editor API, not the overlay DOM

We assert via `window.__boardEditor.getCollaboratorsOnCurrentPage()` — the same version-stable seam
`e2e/presence-cursors.spec.ts` uses. Each returned `InstancePresence` exposes `userId`
(`user:`-prefixed over the raw identity id), `color`, and `selectedShapeIds` — **the exact data the
overlay consumes** to stroke the bounds. We do NOT assert on the internal canvas overlay DOM (the
`CollaboratorShapeIndicatorOverlayUtil` output is undocumented and version-specific). The
collaborators query already excludes self (`userId neq self`), so every entry is necessarily a peer.

**`getCollaboratorsOnCurrentPage()` (page-filtered, NO idle filter), not the overlay's
`getVisibleCollaboratorsOnCurrentPage()` (page-filtered + idle filter):** the overlay drops a
collaborator idle beyond `collaboratorInactiveTimeoutMs`, but the spec asserts immediately after the
selection action (the collaborator is freshly active) on the **presence DATA** the overlay consumes —
so idle-timeout flake is avoided. Both reflect the SAME `instance_presence.selectedShapeIds`; if the
field/seam ever changes, the gate goes red rather than false-green.

### 3. The gate (`e2e/presence-selection.spec.ts`)

Two `browser.newContext()` clients (Alice, Bob) on the SAME board, each seeded a deterministic
identity (id + `color` from `IDENTITY_COLORS`) via `addInitScript` BEFORE `goto`, so the peer-side
assertion checks the EXACT seeded color and `identitySchema` accepts the seed verbatim. Both ways +
deselect:

1. Alice creates a geo shape (`editor.createShape({type:'geo'})`, the `e2e/multiplayer.spec.ts`
   pattern) and captures its id.
2. The shape must propagate so Bob **renders** it (`expect.poll` Bob's `getCurrentPageShapeIds()` to
   contain the id) — a peer can only show bounds for a shape it actually holds, and the overlay
   filters `selectedShapeIds` to rendering shapes.
3. Alice selects it (`editor.select(<id>)`).
4. ASSERT on Bob: `expect.poll` until exactly one collaborator whose `userId === 'user:'+ALICE.id`
   has `selectedShapeIds` containing Alice's shape id AND `color === ALICE.color` — the
   (owner, color, selected shapes) the overlay would stroke.
5. Symmetric Bob → Alice.
6. **DESELECT** proof: Alice `selectNone()` → Bob polls Alice's collaborator `selectedShapeIds` back
   to length 0 — proving the bounds **clear** when the selection clears, not merely that a non-empty
   set once appeared (which a stuck-positive could fake). Symmetric for Bob.

All cross-context reads use `expect.poll`; no wall-clock sleeps. The one-shot ACTION `evaluate`s
(create/select/deselect) are wrapped in a small `withContextRetry` that retries only on
"Execution context was destroyed" — the shared `next dev` server can HMR-reload a page mid-evaluate
under the full single-worker suite (a harness/dev-server race, not a product bug; the isolated spec
never sees it). Polled reads already self-retry, so they are not wrapped.

### 4. Confirmed a genuine gate (not a false green)

Per ADR-0012 discipline: temporarily breaking room-sharing in `server/rooms.ts getOrCreateRoom`
(force a fresh room per connect, so two clients don't share presence) made Alice's shape never
propagate to Bob, and the spec **failed** at the propagation poll. Reverting left `server/rooms.ts`
byte-identical (sha256 unchanged) and the spec passes. The deselect sub-case additionally guards
against a stuck-positive (a non-clearing selection would fail it).

### 5. The literal <200ms budget defers to Phase 6 T6.3

Consistent with ADR-0012/0014, we assert CORRECTNESS (the selection propagates with the right
owner + color and clears on deselect) within a generous propagation budget, never the literal <200ms
NFR-1 bound — a hard latency bound is CI-flaky under `next dev` + single-worker Playwright and would
measure the harness, not the product. The budget is verified at hardening time (T6.3).

## Consequences

- **No app/server code FROM T4.3:** T4.3's only new file is `e2e/presence-selection.spec.ts`. T4.3
  itself makes no change to `components/BoardCanvas.tsx`, `components/PresenceList.tsx`, `server/*`,
  or `lib/*`. (The `BoardCanvas.tsx` edit and new `PresenceList.tsx` visible in the *cumulative*
  Phase-4 branch diff are **T4.2's** deliverables (ADR-0015), landing in the same Phase-4 merge — see
  the "Note on the combined Phase-4 diff" under Decision §1.) Presence remains ephemeral
  (CONVENTIONS §7); the sync server stays the only writer of canvas state.
- **Gates:** `npm run verify` green — 175 pass / 23 DB-gated-skip, **unchanged** (no verify-lane code
  moved — there is no new pure logic or component to unit-test, mirroring T4.1). `npm run test:e2e`:
  29 pass (the new selection spec plus cursors, roster, multiplayer, reconnect, persistence,
  sync-server). No new `any`, no disabled lint rules.
- **Phase 4 done on the feature branch, awaiting the human-gated merge:** T4.1–T4.3 are committed on
  `feat/t4.3-peer-selection-bounds` with the exit gate (two-context E2E asserts cursor propagation and
  presence join/leave) green. The agent is **blocked from merging into `main`** (CLAUDE.md Golden Rule
  3/5 — `main` is human-gated), so the final landing is a human merge; the work is durable on the
  branch (no longer uncommitted working-tree changes that a `git clean` would lose).
- **Risk — tldraw API drift (the standing CLAUDE.md warning):** the conclusion rests on the installed
  build — `CollaboratorShapeIndicatorOverlayUtil` being in `defaultOverlayUtils` and merged by
  `<Tldraw>` by default, and `instance_presence` carrying `selectedShapeIds`. If a future upgrade
  removes the default overlay or renames the field, bounds would silently stop rendering; the e2e gate
  asserts the OBSERVABLE presence state the overlay consumes, so a contract change turns the gate red
  rather than false-green.
- **Known log noise (benign):** as in ADR-0011/0012/0014/0015, deleting a board in `afterEach` while
  its room is still warm logs one swallowed FK-violation save error — the logged-not-thrown robustness
  path, not a test failure.
