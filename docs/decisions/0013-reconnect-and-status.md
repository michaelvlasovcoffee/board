# ADR-0013 — Reconnect, buffering, and resync are library-provided; the only new app code is a `connectionStatus`-driven "reconnecting" badge

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T3.2)
**Relates to:** ADR-0007 (verified tldraw 5.1 sync API), ADR-0011 (sync-store wiring), ADR-0012 (T3.1 verification-only)

## Context

T3.2 (Phase 3) requires that, when a client's WebSocket drops, the system **auto-reconnects and
reconciles state without losing the user's un-acknowledged local changes** (AC-3.3), and that **while
disconnected it surfaces a visible "reconnecting" status, cleared on successful resync** (AC-3.4).

Auto-reconnect, local-change buffering, and resync-on-reconnect are **already provided by tldraw's
`TLSyncClient` inside `useSync`** — there is no app/server code to write for that half. Confirmed in
`@tldraw/sync-core`: the persistent client socket "Handles automatic reconnection", and the client keeps
a buffer of un-acknowledged local changes (`pendingPushRequests`, `incomingDiffBuffer`) that, on
reconnect, **rebase on the server's state and fire off a new push request**. So AC-3.3 is a
**verification** task on shipped library behaviour (mirroring T3.1 / ADR-0012), not new logic — writing a
custom reconnect/queue in the web app would duplicate `TLSyncClient` and risk making the web app a second
writer of canvas state (CONVENTIONS §7).

The **only** new app code is for AC-3.4: a visible status. `useSync` returns a `TLStoreWithStatus` whose
`synced-remote` variant carries `connectionStatus: 'offline' | 'online'` (verified in
`@tldraw/editor`'s `TLStoreWithStatus`). On a mid-session WS drop, tldraw keeps `status === 'synced-remote'`
but flips `connectionStatus` to `'offline'` while it auto-reconnects, then back to `'online'` when the
socket reconnects — the closest signal the store union exposes. tldraw then completes its document
re-handshake/replay; there is no separate "document fully resynced" flag, so the badge clears on
reconnect, marginally before resync completes (the e2e asserts correctness, not that exact instant).

## Decision

### 1. AC-3.3 ships as a Playwright-only proof; zero app/server code change for reconnect/buffer/resync
The deliverable is `e2e/reconnect.spec.ts`, reusing the helper shape of `e2e/multiplayer.spec.ts` +
`e2e/board-persistence.spec.ts` (create board via `POST /api/boards`; `afterEach` DELETEs each id; drive
the canvas through `window.__boardEditor`; `expect.poll`, no wall-clock sleeps). A WS drop is forced with
`context.setOffline(true)` and restored with `setOffline(false)` — the chosen disconnect mechanism for the
e2e gate (it cuts ALL of that context's network, which is exactly a connection loss). Two AC-3.3 cases:
- **Single client, buffered edit survives + is persisted:** go offline, create a shape *while offline*
  (buffered locally), restore connectivity; assert the shape is still present locally, then (after the
  debounce, with the page closed) reopen in a FRESH context and assert it was restored from the
  server-side snapshot — proving the buffered edit was flushed to the server on reconnect, not lost.
- **Two contexts, no lost updates across a drop:** drop only Alice; Alice edits offline while Bob (online)
  edits; restore Alice; assert BOTH contexts converge to the same sorted shape-id set (Alice's buffered
  edit rebased on Bob's and was not lost).

### 2. AC-3.4 is the only new app code: a `connectionStatus`-driven overlay badge in `<BoardCanvas>`
`<BoardCanvas>` renders a small always-mountable "Reconnecting…" overlay (`data-testid="reconnecting-status"`,
`aria-live="polite"`) when the store is connecting (`status === 'loading'`) OR its live connection has
dropped (`status === 'synced-remote' && connectionStatus === 'offline'`), and hides it once synced AND
online. The trigger MUST key off `connectionStatus`, not just `status`: a drop on an already-synced store
stays `synced-remote` with `connectionStatus` flipping to `'offline'`, so a `status`-only check would never
show the badge. A pure `isReconnecting(store)` narrows the discriminated union (no `any` —
`connectionStatus` only exists on the `synced-remote` variant).

### 3. The canvas stays mounted across drops to preserve the local-change buffer
`<Tldraw store={store}>` is rendered **unconditionally** in every *recoverable* state; the badge is a
**sibling overlay**, never a conditional that swaps the canvas out. Unmounting `<Tldraw>` while offline
would destroy the in-memory `TLSyncClient` and its un-acked-change buffer, breaking AC-3.3. A Vitest case
pins this: under `status === 'loading'` the badge renders AND `<Tldraw>` is still mounted exactly once.

### 5. The terminal `error` store status is its own visible state, never handed to `<Tldraw>` (review fix)
`useSync` also emits `{ status: 'error', error }` on a **non-recoverable** close — NOT_FOUND, FORBIDDEN,
NOT_AUTHENTICATED, RATE_LIMITED, or any fatal sync error. This is a distinct **disconnection class**: the
client is disconnected and will *not* auto-reconnect, so AC-3.4's "surface a visible status while
disconnected" still applies — but it is terminal, not the transient `reconnecting` blip. The original
T3.2 `isReconnecting` only handled `loading` and `synced-remote`, so `error` fell through to no UI; worse,
`<Tldraw store={store}>` was rendered unconditionally and `TldrawEditor` does `case 'error': throw
store.error` **during render**, which — with no error boundary on the route — crashed the whole board page
(dev overlay / blank prod error). Fix: `<BoardCanvas>` now branches on `store.status === 'error'` and
renders a distinct, non-transient error banner (`data-testid="sync-error-status"`, `role="alert"`)
**instead of** `<Tldraw>` (so the throwing render path is never entered). As defense-in-depth,
`app/board/[id]/error.tsx` is a route-scoped Next.js error boundary (Client Component; logs the error,
offers retry + a link back to `/boards`) so *any* unexpected render throw in the segment degrades to a
recoverable view rather than crashing the route. Two Vitest cases pin it: an error store does NOT throw on
render (the boundary contract) and the visible `sync-error-status` banner is shown (not the reconnecting
badge). The `tldraw` test mock now mirrors the real `case 'error': throw store.error` so this is exercised
faithfully in the verify lane.

### 4. Status correctness, not a latency bound
As in ADR-0012, the e2e gate asserts the *correctness* property (the badge appears on drop and clears on
resync; the buffered edit survives and reconciles), with generous `expect.poll` timeouts (tldraw's
reconnect uses internal backoff; under `next dev` + single-worker Playwright resync can take seconds). The
literal <200 ms NFR-1 latency budget is deferred to Phase 6 T6.3.

## Consequences

- **Scope held:** no custom reconnect/queue logic in the web app; no presence/live cursors (Phase 4). The
  only app delta is the `<BoardCanvas>` badge + `isReconnecting` helper, the `error`-status banner, and the
  `app/board/[id]/error.tsx` route boundary (review fix, decision §5). `server/*` is unchanged.
- **Verify lane (always green):** `tests/board/board-canvas.test.tsx` gains five cases (online → no badge;
  synced+offline → badge; loading → badge AND `<Tldraw>` stays mounted; error store → does NOT throw on
  render; error store → visible `sync-error-status` banner, no reconnecting badge). `npm run verify` green.
- **E2E gate:** `e2e/reconnect.spec.ts` (3 cases) green; full `test:e2e` 26 pass (no regressions). This
  completes the Phase 3 exit gate's "forced disconnect recovers without loss" clause.
- **DB-gated:** the reconnect specs need a shared room + persistence, so `DATABASE_URL` must be set
  (`docker compose up -d db`; CI `verify-db` / Playwright `webServer` loads `.env.local`). A missing
  `DATABASE_URL` is surfaced, never worked around (CLAUDE.md golden rule 5).
- **Known log noise (benign):** as in ADR-0011/0012, deleting a board in `afterEach` while its room is
  still warm logs one swallowed FK-violation save error — the logged-not-thrown robustness path, not a
  failure.
