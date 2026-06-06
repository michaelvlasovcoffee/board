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

## Phase 3 — multiplayer + reconnect (AC-3.1/3.2/3.3/3.4)

- **Multi-client broadcast + convergence (T3.1, AC-3.1/3.2) is already provided** by `TLSocketRoom`:
  it holds the authoritative in-memory document, merges each client's diffs conflict-free, and
  rebroadcasts to all other sessions. Our `RoomRegistry` returns the SAME room per board id, so every
  client of a board shares it. So T3.1 needs **no new server logic** — it needs the **two-context
  Playwright proof**: open the same board in two `browser.newContext()` pages (Alice + Bob), draw in
  Alice, assert it appears in Bob (poll `window.__boardEditor.getCurrentPageShapeIds().size`), and make
  concurrent edits in both and assert both converge to the same shape set. Drive via the exposed
  `__boardEditor` (deterministic), not pointer math. (AC-3.1's "< 200 ms" is NFR-1 perf, sanity-checked
  in Phase 6 — the Phase 3 *correctness* gate is "appears + converges", with a generous web-first
  timeout so it isn't CI-flaky.)
- **Reconnect status (T3.2, AC-3.3/3.4):** `useSync`'s `RemoteTLStoreWithStatus` is a union (verified
  in `@tldraw/editor`):
  - `{ status: 'loading' }` — initial connect / resync, no store yet
  - `{ status: 'synced-remote', connectionStatus: 'online' | 'offline', store }`
  - `{ status: 'error', error }`
  tldraw **internally** auto-reconnects and buffers/replays un-acked local changes (AC-3.3) — we don't
  reimplement that; we **reflect** it. Render a visible **"Reconnecting…"** indicator (AC-3.4) when
  `status === 'loading'` (after the first sync) OR (`status === 'synced-remote' && connectionStatus ===
  'offline'`), and CLEAR it when `synced-remote && online`. `<BoardCanvas>` already holds the store —
  read its status there and render a small fixed-position banner over the canvas; keep passing the
  store to `<Tldraw>` regardless (tldraw renders the canvas from the last-synced state while offline).
  E2E (AC-3.4): with two contexts up, force Alice offline (`page.context().setOffline(true)` — or kill
  the sync server briefly), assert the "Reconnecting…" banner is visible, restore connectivity, assert
  it clears and a peer edit re-appears (resync without lost local changes).

## Phase 4 — presence & live cursors (AC-4.1/4.2/4.3)

Presence is **already broadcast** by `useSync`'s default user store (keyed on the `userPreferences`
name + color we set in `<BoardCanvas>`), and `<Tldraw>` **renders peer cursors automatically** (name
label + color). So:

- **T4.1 live cursors (AC-4.1):** no new rendering code — it's built in. The gate is the **two-context
  E2E**: move Alice's pointer over the canvas (`page.mouse.move` over `.tl-canvas`), then assert on
  **Bob's** editor that a peer is present with Alice's name/color and a non-null cursor. Robust,
  non-brittle read (mirrors the multiplayer specs): `editor.getCollaborators(): TLInstancePresence[]`
  — each record has `{ userId, userName, color, cursor: {x,y} | null, selectedShapeIds, lastActivityTimestamp }`.
  Prefer asserting `getCollaborators()` over scraping cursor DOM nodes (selector drifts between tldraw
  versions); if a DOM assertion is wanted too, verify the live class against installed tldraw first.
- **T4.2 presence list (AC-4.2):** the only real new app code. A small component rendered as a CHILD of
  `<Tldraw>` (so it gets the editor via `useEditor()` from `tldraw`) listing active collaborators by
  name + color. Read reactively — either `useValue('peers', () => editor.getCollaborators(), [editor])`
  (`useValue` is in **`@tldraw/state-react`**; add it as an explicit dep, or import via the portable
  path below) OR plain React: `useEditor()` + `useState` seeded from `getCollaborators()` + a
  `editor.store.listen(update, { scope: 'presence' })` subscription that re-reads on presence change
  (cleanest — no extra dep). Join/leave (AC-4.2 within 1s) falls out of the presence records appearing/
  disappearing. E2E: with two contexts, Bob's list shows Alice; close Alice's context → Bob's list drops
  her.
- **T4.3 peer selection bounds (AC-4.3, nice-to-have):** tldraw already renders remote selection bounds
  from `selectedShapeIds` in presence — likely zero code. Treat as non-blocking (PRD AC-4.3 "MAY").

Identity note: cursors/presence carry this browser's `LocalIdentity` because `<BoardCanvas>` pushes it
via `setUserPreferences` (and `useSync`'s default user store reads those same prefs). The editable-name
half of AC-6.1 is already covered by `lib/identity.ts`; Phase 4 proves it reaches peers.

## Phase 5 — hardening (T5.1 sync security, T5.2 eviction, T5.3 logs, T5.4 a11y + share link)

All server hardening lives in the `server.on('upgrade')` handler (`server/sync-server.ts`) +
`server/rooms.ts` `connectionPath`. Do it WITHOUT breaking the existing realtime specs:

- **Origin/same-site allowlist (NFR-4):** the danger is a malicious WEB PAGE opening a cross-site WS
  (browsers always send `Origin`). So **reject only when `Origin` is PRESENT and NOT allowlisted**;
  PERMIT a missing `Origin` (non-browser clients — e.g. the raw-`ws` probes in
  `e2e/sync-server.spec.ts` — send none and already hold the capability id). Allowlist from env
  (default to the web app's own origin, e.g. `http://localhost:3000` derived from `PORT`/a new
  `ALLOWED_ORIGIN`/`NEXT_PUBLIC_*`). The browser e2e specs connect from `http://localhost:3000`, which
  MUST be allowlisted — wire the allowed origin into the playwright sync `webServer` env so the suite
  stays green. Unit-test the pure `isAllowedOrigin(origin, allowlist)` in the verify lane.
- **Board existence on connect (NFR-4):** in the upgrade handler, before creating a room, check the
  board exists (`getBoard(db, id)`); refuse the upgrade (close) if not — stops well-formed-but-unknown
  ids from allocating rooms. The boards CRUD already has `getBoard`. Note: a board can still be DELETED
  while a room is warm (the `afterEach` FK-violation log noise) — fix that at the persistence layer:
  on a save FK violation, **evict the room** (the board is gone, keep nothing) instead of only logging.
- **Bound message/snapshot size (NFR-4):** `new WebSocketServer({ noServer: true, maxPayload: <bytes> })`
  (a generous but finite cap, e.g. a few MB — snapshots are whole-document); optionally guard snapshot
  size on persist. Make the cap a named constant.
- **Per-IP connection rate limit (NFR-4):** a small in-memory limiter keyed on `req.socket.remoteAddress`
  (token-bucket or fixed-window). Refuse the upgrade past the limit. Unit-test the pure limiter.
- **T5.2 last-user-leave persist + eviction (AC-5.2):** ALREADY implemented in Phase 2 (`RoomRegistry`
  eviction → `dispose()` final flush, read-after-write safe; `rooms.int.test.ts` AC-5.2 + the live
  `onSessionRemoved`→evict e2e prove it). T5.2 is mostly verification/strengthening — don't rebuild it.
- **T5.3 observability (NFR-6):** structured (JSON-line) logs for connect/disconnect/persist
  success+failure/errors; keep `/healthz`. The current `[sync] …` logs already cover the events —
  formalize them as structured records and pin the contract with a unit test of the log helper.
- **T5.4 a11y + error states + SHARE LINK (NFR-7, AC-6.2/6.3):** AC-6.2 needs a **"Copy share link"**
  control (board page / header) that copies the board URL (`window.location.href` — the unguessable id
  IS the capability; no token). AC-6.3 (open a valid link → admitted) already works. Plus a11y polish
  on app chrome (board-not-found already exists; rename inline-edit; keyboard nav). Use the platform
  clipboard API with a graceful fallback; unit-test the pure share-url builder; e2e the copy flow.

## Source of truth

Verified against the installed type definitions on 2026-06-06:
`node_modules/@tldraw/sync-core/dist-cjs/index.d.ts` (`TLSocketRoom`, `InMemorySyncStorage`,
`RoomSnapshot`, `TLSocketRoomOptions`, `WebSocketMinimal`) and
`node_modules/@tldraw/sync/dist-cjs/index.d.ts` (`useSync`, `UseSyncOptionsBase`), plus
<https://tldraw.dev/docs/sync>.
