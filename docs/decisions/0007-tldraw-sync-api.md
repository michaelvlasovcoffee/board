# ADR-0007 — Verified tldraw sync API (5.1.0) for Phase 2/3

**Status:** Accepted · **Date:** 2026-06-06 · **Supersedes the "shape-only" skeleton in ARCHITECTURE §3.2**

## Context

CLAUDE.md / ARCHITECTURE §3.2 / CONVENTIONS §7 all warn: *tldraw sync APIs evolve — verify the
current API against <https://tldraw.dev/docs/sync> before implementing the sync layer.* The
ARCHITECTURE code skeleton (`new TLSocketRoom({ initialSnapshot, onDataChange })`) is **shape, not
gospel**. This ADR records the **actually-verified** API of the installed packages so Phase 2 (T2.2
sync server, T2.3 persistence, T2.4 connect one client) and Phase 3 (multiplayer, reconnect) build
against reality.

**Installed (locked in `package-lock.json`):** `tldraw@5.1.0`, `@tldraw/sync@5.1.0`,
`@tldraw/sync-core@5.1.0`. Verified by reading the shipped `.d.ts` in `node_modules` **and**
cross-checking <https://tldraw.dev/docs/sync>.

## Decision — use the current (non-deprecated) `storage` API

### Server (`server/sync-server.ts`, `server/persistence.ts`) — `@tldraw/sync-core`

- **`initialSnapshot` and `onDataChange` are DEPRECATED** in 5.1.0 (the `.d.ts` marks both
  `@deprecated`). Use the **`storage`** option with `InMemorySyncStorage` instead — this is the
  canonical pattern in the live docs.

```ts
import { InMemorySyncStorage, TLSocketRoom, type RoomSnapshot } from '@tldraw/sync-core'

// loadSnapshot(boardId): RoomSnapshot | null   (read jsonb from Postgres via Drizzle)
const loaded = await loadSnapshot(boardId)

const storage = new InMemorySyncStorage({
  snapshot: loaded ?? undefined,          // null/undefined -> fresh empty room
  onChange: () => scheduleSave(boardId),  // DOCUMENT changes only (presence is not in the doc store)
})

const room = new TLSocketRoom({
  storage,
  // schema is OPTIONAL. Omit for the default tldraw shape set (matched client+server at 5.1.0).
  // If a fresh-room validation issue ever appears, pass an explicit default schema:
  //   import { createTLSchema } from '@tldraw/tlschema'
  //   schema: createTLSchema()   // defaults shapes->defaultShapeSchemas, bindings->defaultBindingSchemas
  onSessionRemoved: (room, { numSessionsRemaining }) => {
    if (numSessionsRemaining === 0) {
      // AC-5.2: last collaborator left -> final persist, then evict.
      void persistNow(boardId, room.getCurrentSnapshot()).then(() => evict(boardId))
    }
  },
})
```

- **Accept a WebSocket** (one room per board id, lazily created, kept in a `Map`):
  `room.handleSocketConnect({ sessionId, socket })`. `sessionId` is per browser tab/connection
  (mint one per socket, e.g. `crypto.randomUUID()`); `socket` is the `ws` `WebSocket` — it satisfies
  the `WebSocketMinimal` interface (`send(string)`, `addEventListener?('close'|'error'|'message')`,
  `close()`). The `ws` library is the one tldraw's own simple-server-example uses.
- **Persist:** `room.getCurrentSnapshot(): RoomSnapshot` (or `storage.getSnapshot()`) → store as
  **jsonb** (ADR-0001). `RoomSnapshot` is plain JSON: `{ clock?, documents: [{state, lastChangedClock}], schema?, tombstones? }`.
- **Ref-count / eviction:** `room.getNumActiveSessions()` and the `onSessionRemoved` callback (above).
  `room.close()` evicts. Sessions linger a few seconds after socket close (smooths reconnects), so
  prefer `onSessionRemoved`'s `numSessionsRemaining` over counting socket `close` events.
- **Debounced persistence (AC-5.1):** debounce `scheduleSave` ~1–2 s after the last `onChange`;
  always `persistNow` on eviction (AC-5.2). Keep snapshot writes idempotent (upsert by `board_id`).
- Validate `boardId` on connect (exists in `boards` + matches `boardIdSchema`) before creating a room
  (NFR-4, Phase 5 T5.1). Keep `/healthz` (NFR-6).

### Client (`components/BoardCanvas.tsx`, `'use client'`) — `@tldraw/sync` + `tldraw`

```tsx
import { Tldraw, defaultShapeUtils, defaultBindingUtils, inlineBase64AssetStore } from 'tldraw'
import { useSync } from '@tldraw/sync'
import 'tldraw/tldraw.css'

const store = useSync({
  uri: `${process.env.NEXT_PUBLIC_SYNC_URL}/connect/${boardId}`, // ws://localhost:5858/connect/:id
  assets: inlineBase64AssetStore,   // MVP has no uploads (PRD §7); base64 inline is fine here
  // schema options: pass the same defaults the <Tldraw> uses (or omit for full defaults)
  shapeUtils: defaultShapeUtils,
  bindingUtils: defaultBindingUtils,
})

// store.status: 'loading' | 'synced-remote' | 'error'  ← drives the reconnect UI (AC-3.4)
return <Tldraw store={store} userInfo={userInfo} shapeUtils={defaultShapeUtils} bindingUtils={defaultBindingUtils} />
```

- **`assets` is a REQUIRED field** of `useSync`. `inlineBase64AssetStore` (from `@tldraw/editor`,
  re-exported by `tldraw`) is the documented no-backend option — acceptable because image/file upload
  is explicitly **out of scope** (PRD §7).
- **Presence / identity (AC-4.1, AC-6.1):** `useSync` takes an optional `users?: TLUserStore`; when
  omitted it uses a **localStorage-backed user-preferences** store by default. Feed Board's
  `lib/identity.ts` `{id,name,color}` into tldraw `userPreferences` / `<Tldraw userInfo={…}>` so
  cursors + presence carry the right name + color. `LocalIdentity` was deliberately shaped as a
  `TLUserPreferences` subset (ADR-0005) for exactly this.
- **Reconnect status (AC-3.3/3.4):** the store status (`loading` after an initial `synced-remote`, or
  `error`) is the signal for a visible "reconnecting" indicator. tldraw handles buffering/resync of
  un-acked local changes internally; the UI only reflects status.
- **`store` is passed directly** to `<Tldraw store={store} />` (the hook returns the
  store-with-status wrapper the component understands).

## Consequences

- We diverge from the ARCHITECTURE §3.2 skeleton (`initialSnapshot`/`onDataChange`) because those are
  deprecated in 5.1.0; the `storage` + `InMemorySyncStorage` path is current and equally simple for a
  whole-document jsonb model. Our persistence adapter stays ~40 lines (load jsonb → snapshot;
  `getCurrentSnapshot()` → jsonb).
- Async Server Components + realtime can't be unit-tested → all of Phase 2/3's AC are pinned by
  **Playwright** (single-context persistence for Phase 2; two-context multiplayer for Phase 3), per
  CONVENTIONS §5.
- **Reversibility:** if `InMemorySyncStorage` proves limiting, `SQLiteSyncStorage` (also exported) or
  the deprecated `initialSnapshot`/`onDataChange` path remain available; the persistence adapter is the
  only seam that changes.

## Phase 2 test strategy — persistence & restart (AC-5.1/5.3/5.4)

Realtime + async RSC can't be unit-tested → these are **Playwright** specs (`e2e/persistence.spec.ts`).
A reload while the room is still warm in memory only proves the server round-trip, NOT Postgres
durability — so durability tests must force a **cold room** (or a real restart) between edit and
re-open:

- **Persist happened (AC-5.1):** after an edit, poll until the `board_snapshots` row exists / its
  `updated_at` advances. Expose a tiny **test-only** read (e.g. `GET /api/boards/[id]/snapshot`
  returning `{ exists, updatedAt }`, or query Drizzle in a Node fixture). Assert it appears within
  the debounce window (~1–2 s). Do **not** sleep on wall-clock; poll with `expect.poll`.
- **Durable reload (AC-5.3), no process restart:** edit → close the page / navigate away so the
  **last client leaves** → the room's `onSessionRemoved (numSessionsRemaining===0)` does a final
  persist + `room.close()` (eviction). Re-open the board → the room **cold-loads from Postgres** →
  assert the shape is present. This proves Postgres durability without restarting anything.
- **Restart all processes (AC-5.4):** the literal exit-gate test. Keep the sync server on `:5858`
  (its `NEXT_PUBLIC_SYNC_URL` is fixed), then within the spec **kill and respawn** it:
  `lsof -ti:5858 | xargs kill` → `spawn('npx', ['tsx','server/sync-server.ts'], { env })` → wait for
  `GET :5858/healthz` 200 again → reload the page → tldraw `useSync` auto-reconnects (AC-3.3) → the
  room cold-loads from Postgres → assert the shape persists. Clean up the spawned process in
  `afterAll`. (Playwright's `webServer` started the original; killing it is fine — the spec owns the
  restarted instance.) Gate this single spec with `test.describe.serial` and a generous timeout.

Persist must be **debounced** (~1–2 s, AC-5.1) and **always run on eviction** (AC-5.2). Snapshot
writes are an **upsert** by `board_id` (idempotent). The web app must NEVER write canvas state — only
the sync server (CONVENTIONS §7).

## Source of truth

Verified against the installed type definitions on 2026-06-06:
`node_modules/@tldraw/sync-core/dist-cjs/index.d.ts` (`TLSocketRoom`, `InMemorySyncStorage`,
`RoomSnapshot`, `TLSocketRoomOptions`, `WebSocketMinimal`) and
`node_modules/@tldraw/sync/dist-cjs/index.d.ts` (`useSync`, `UseSyncOptionsBase`), plus
<https://tldraw.dev/docs/sync>.
