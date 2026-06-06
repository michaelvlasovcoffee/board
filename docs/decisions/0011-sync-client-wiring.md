# ADR-0011 — Wiring one client end-to-end: the `useSync` store, the sessionId handshake, and eviction-as-restart

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T2.4)
**Supersedes:** ADR-0009 §1 (local-first `persistenceKey`)

## Context

T2.4 closes Phase 2: it makes a single client durably persist canvas state and restore it on open
(AC-5.3 reload-restores; AC-5.4 restart-restores). T2.1 shipped `<BoardCanvas>` against tldraw's local
`persistenceKey` (per-browser IndexedDB) as a deliberate placeholder (ADR-0009 §1); T2.2/T2.3 built the
sync server, its Postgres persistence adapter, the debounced save, load-on-room-init, and
eviction-flush. The only remaining wiring is the **client**: swap the local store for the WebSocket
store backed by the sync server, so the sync server becomes the authoritative writer (CONVENTIONS §7).

## Decision

### 1. `<BoardCanvas>` uses the `useSync` store — `persistenceKey` is dropped
The canvas now calls `useSync({ uri, assets })` (from `@tldraw/sync` 5.1) and hands the returned
`RemoteTLStoreWithStatus` straight to `<Tldraw store={…}>`. tldraw renders its own loading/error UI
from that status; the editor (and `window.__boardEditor`) only exists once it mounts, i.e. after the
store reaches `synced-remote`. The local `persistenceKey` is **removed** — keeping it would make the
browser a second writer of canvas state, violating "the sync server is the only writer" (CONVENTIONS
§7). `assets` is required by `useSync`; we use tldraw's `inlineBase64AssetStore` for the MVP (external
blob storage is deferred, PRD §7). Identity (`setUserPreferences`) and the editor-exposing `onMount`
carry over unchanged from T2.1.

### 2. The connect URI is one pure, validated builder (`lib/sync-url.ts`)
`buildSyncConnectUri(NEXT_PUBLIC_SYNC_URL, boardId)` → `<base>/connect/<boardId>`. It Zod-validates the
base (must be `ws(s)://`; a missing/`http` value throws loudly rather than silently opening the wrong
connection) and the board id, trims a trailing slash, and is the **single** place the client path
agrees with the server's `/connect/:id` route (`server/rooms.ts` `connectionPath`). Pure logic → unit
tested in the always-on `verify` lane; the live ws round-trip is the Playwright gate.

### 3. The server MUST reuse the client's `sessionId` (handshake correctness)
The tldraw sync client opens `…/connect/:id?sessionId=<its own id>&storeId=…` and tags every sync
message with that `sessionId`, discarding anything for a different session. T2.2's entrypoint minted a
fresh `randomUUID()` server-side, so the client ignored all the room's replies and the canvas hung in
`loading` forever. The fix: a unit-tested `sessionIdFromUrl(req.url)` extracts the client's id and the
entrypoint reuses it (falling back to a generated id only when absent, e.g. a raw probe socket in e2e).

### 4. Resolve the room BEFORE completing the WS upgrade (async-gap race)
Creating a room cold-loads its snapshot from Postgres (async), and `room.handleSocketConnect` is what
attaches the socket's `message` listener. The original entrypoint upgraded first and `await`ed the room
afterwards — so the client's **first** frame (its `connect` request, sent the instant the socket opens)
arrived *during* the cold-load with no listener attached and was silently dropped, again hanging the
canvas in `loading`. Reproduced in isolation: a 50 ms gap before `handleSocketConnect` loses the frame.
The fix: `registry.getOrCreateRoom(boardId)` is awaited **before** `wss.handleUpgrade`, so
`handleSocketConnect` runs synchronously inside the upgrade callback and no early frame is missed. On a
load failure the upgrade is refused (`socket.destroy()`) instead of leaking a half-open socket.

### 5. A failed debounced save is logged, never thrown
The debounce timer fires the save fire-and-forget. A transient failure (e.g. a board deleted
mid-session → FK violation on `board_snapshots`) would surface as an **unhandled rejection** and crash
the long-lived sync process — taking down every other board's room. The persister gained an optional
`onError(err)` hook; the timer path now `.catch`es into it (the eviction `flush()` already had its own
catch). The room factory wires `onError` to structured logging. State stays pending-free, so the next
change re-arms a fresh save and a transient failure self-heals.

### 6. AC-5.4 is proven by room eviction, not a process kill (E2E strategy)
A real process restart is awkward under the shared Playwright `webServer` (killing `start:sync`
mid-suite would break every other spec). Instead the AC-5.4 spec drives the *same* durability path:
edit → wait the debounce → close the page so the last session leaves → the room flushes its final
snapshot and the registry evicts it (polled via the `SYNC_DEBUG` `/debug/rooms` seam until gone) →
reopen in a **fresh** browser context so the room is re-created **cold**, reading the snapshot back out
of Postgres. Whether the room was dropped by eviction or by a process restart, the restored state comes
from the same Postgres row through the same cold-load. AC-5.3 reopens in a fresh context with cleared
IndexedDB so a pass can't come from the originating browser's local cache.

## Consequences

- **Testing split (CONVENTIONS §5):** `verify` gets `tests/lib/sync-url.test.ts`, the rewritten
  `tests/board/board-canvas.test.tsx` (mocks `@tldraw/sync` + `tldraw`; asserts `useSync` is called
  with the connect uri, the synced store reaches `<Tldraw>`, **no** `persistenceKey`, identity +
  `onMount` preserved), new `sessionIdFromUrl` cases in `tests/server/rooms.test.ts`, and a persister
  unhandled-rejection case. The live persist→reload/restart behaviour is the Playwright gate
  `e2e/board-persistence.spec.ts` (AC-5.3 + AC-5.4).
- **Regression surface:** `e2e/board-canvas.spec.ts` (AC-2.1–2.3) and `e2e/sync-server.spec.ts` stay
  green over the now-synced store — the editor-driving `window.__boardEditor` seam is unchanged.
  `verify` green (162 pass / 22 DB-gated-skip; 184 with `DATABASE_URL`); `test:e2e` 19 pass.
- **`DATABASE_URL` required for the e2e sync server** to persist (else AC-5.4 cannot be proven); the
  Playwright sync `webServer` loads `.env.local`, and CI's `verify-db` job provides Postgres.
- **Known log noise (benign):** deleting a board whose room is still warm (test afterEach) logs one
  swallowed FK-violation save error — the §5 robustness fix turning a crash into a log. Real behaviour:
  a board genuinely deleted mid-session should fail its final save loudly but not take the process down.
- **Out of scope (Phase 3+):** multi-client broadcast/convergence (T3.1), reconnect + "reconnecting" UI
  (T3.2), and live cursors/presence (Phase 4) are untouched — `<BoardCanvas>` stays minimal.
