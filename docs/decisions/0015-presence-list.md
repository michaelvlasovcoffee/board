# ADR-0015 — The presence roster (T4.2) is a real component that READS broadcast presence; reactive via `useValue`, sourced from `getCollaborators()`

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T4.2)
**Relates to:** ADR-0014 (live cursors; presence broadcast end to end), ADR-0013 (always-mounted `<Tldraw>`, reconnect/status), ADR-0011 (sync-store wiring; sync server is the only writer), ADR-0005 (local identity), ADR-0012 (convergence = correctness, hard latency budget defers to T6.3)

## Context

T4.2 (Phase 4) requires AC-4.2: WHEN a user joins or leaves a board THE SYSTEM SHALL update the
**presence list of active collaborators** for everyone on the board within ~1s.

Unlike T4.1 (cursors), this is **NOT verification-only**. tldraw renders live cursors but ships **no
roster UI**, so the list is genuinely app code. Critically, it still adds **zero new source of truth**:
the presence that drives it (`instance_presence` records — `userId`, `userName`, `color`) is already
broadcast end to end by `useSync` (ADR-0014). The component only **reads** that presence and renders it.
Presence is **ephemeral** (`server/persistence` persists DOCUMENT changes only, CONVENTIONS §7), so there
is no server change and the sync server stays the only writer of canvas state.

## Decision

### 1. A real `components/PresenceList.tsx`, but read-only over existing presence
The deliverable is a small client component that renders a roster of `data-testid="presence-member"`
rows, each a **name + color** (AC-4.2). It introduces no new state, no persistence, no second writer —
it is a pure projection of presence `useSync` already relays.

### 2. Members come from `editor.getCollaborators()`, NOT `getCollaboratorsOnCurrentPage()`
Verified live against the installed tldraw (`CollaboratorsManager.mjs`):
- `getCollaborators()` runs `store.query.records("instance_presence", () => ({ userId: { neq: self } }))`,
  so it **already excludes self** and returns **one latest presence record per peer userId** (deduped,
  sorted). A returned collaborator is therefore necessarily a peer.
- `getCollaboratorsOnCurrentPage()` additionally filters to `currentPageId === self's page`. That is
  WRONG for a board-wide roster: a collaborator who navigates to another tldraw page is still an active
  collaborator on the board, but would **vanish** from a page-filtered list. T4.1's cursor spec used the
  page-scoped query (cursors are page-local); the roster must not.

The roster is **self + peers, deduped by `userId`**. Self is read from the reactive `editor.user`
(`getId()` — the `user:`-prefixed TLUser id, `getName()`, `getColor()`) and seeded **first** into the
dedupe `Map`, so self always wins its id slot and is **counted exactly once** even in the (query-excluded,
defensive) case where a self presence record ever slipped into the peer list. A board always has at least
the local user, so **self is always present** — satisfying that half of AC-4.2 structurally.

### 3. Mounted as a CHILD of the always-mounted `<Tldraw>`; canvas preserved
`useEditor()` only resolves inside the editor context, so `<PresenceList>` is rendered as a **child of
`<Tldraw>`** (which is already kept continuously mounted for AC-3.3, ADR-0013). Verified in `Tldraw.mjs`:
the high-level `<Tldraw>`'s `children` are rendered **alongside** the default UI/canvas (inside
`<TldrawUi>`, as a sibling of `InsideOfEditorAndUiContext`, which renders the default `<Canvas>`), so
passing children does **not** replace the canvas — the editor and canvas are fully preserved. (Only the
low-level `<TldrawEditor>` does `children ?? <Canvas>`; the high-level `<Tldraw>` does not.) A Vitest
regression case in `tests/board/board-canvas.test.tsx` pins that the roster is mounted **inside**
`tldraw-mock`.

### 4. Reactive via `useValue`, so join/leave updates with no manual wiring
The roster is derived with tldraw's `useValue("presence-roster", fn, [editor])` (re-exported from
`tldraw`). `useValue` re-runs `fn` and re-renders whenever **any signal read inside `fn`** changes —
here `editor.user.*` and the `instance_presence` reactive query behind `getCollaborators()`. So a peer
joining or leaving updates the list automatically; there is no manual subscription, effect, or timer.
This is the same reactivity primitive tldraw's own UI uses (`TldrawUiContent` reads `useValue`).

### 5. Tests: pure derivation in Vitest, the realtime join/leave in Playwright
- **Vitest** (`tests/board/presence-list.test.tsx`, a fake editor; `tldraw` mocked so `useEditor` returns
  the fake and `useValue` runs the compute fn): self always present with no peers; one row per peer+self;
  each row shows name AND color (swatch tinted with the presence color); self deduped to exactly one row;
  a peer's row **dropped** when `getCollaborators()` no longer returns it. This is the derivation contract.
- **Playwright** (`e2e/presence-list.spec.ts`, the REAL gate; reuses the presence-cursors harness, two
  `browser.newContext()` clients seeded deterministic via `addInitScript` before `goto`): Alice alone →
  roster of 1 (just herself); **JOIN** — Bob opens the same board → Alice's roster grows 1→2 naming Bob
  and her peer count goes 0→1, and Bob's own roster shows both ("for everyone"); **LEAVE** — Bob closes
  his context (ws closes, the room drops his session) → Alice's roster shrinks 2→1 and peer count 1→0,
  Bob gone. We assert on the **rendered** rows (the user-visible deliverable) and cross-check the editor's
  `getCollaborators()` count, all via `expect.poll` (no wall-clock sleeps).

### 6. Confirmed a genuine gate (not a false green)
Temporarily dropping peers from the roster (iterating an empty list instead of `getCollaborators()`) made
the rendered roster stay at 1 (`["Alice Roster (you)"]`); the e2e failed at the join assertion
(`toHaveLength(2)` received 1). Reverted, leaving `PresenceList.tsx` as shipped.

### 7. The literal <1s budget defers to Phase 6 T6.3
Consistent with ADR-0012/0014, we assert CORRECTNESS (the roster grows on join and shrinks on leave to
the right names) within a generous propagation budget, never the literal <1s AC-4.2 bound — a hard
latency bound is CI-flaky under `next dev` + single-worker Playwright and would measure the harness, not
the product. The 1s budget is verified at hardening time (T6.3).

## Consequences

- **New app code, no new source of truth:** `components/PresenceList.tsx` (read-only over presence);
  `components/BoardCanvas.tsx` mounts it as a child of `<Tldraw>`. `server/*` and `lib/identity.ts` are
  unchanged; presence remains ephemeral (CONVENTIONS §7), and the sync server stays the only writer.
- **Gates:** `npm run verify` green — 175 pass / 23 DB-gated-skip (+6 over T4.1: 5 new presence-list
  cases + 1 board-canvas regression case); no new `any`, no disabled lint rules. `npm run test:e2e`:
  the new presence-list spec plus presence-cursors and board-canvas pass.
- **Scope held:** roster + join/leave ONLY. Peer selection bounds (AC-4.3) remain T4.3; the literal
  <1s NFR defers to T6.3.
- **Known log noise (benign):** as in ADR-0011/0012/0014, deleting a board in `afterEach` while its room
  is still warm logs one swallowed FK-violation save error — the logged-not-thrown robustness path, not
  a test failure.
