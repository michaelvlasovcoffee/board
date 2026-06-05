# Board — Architecture (Design)

> The *design* artifact of the spec-driven workflow. Implements `docs/PRD.md`. Key decisions
> are recorded as ADRs in `docs/decisions/`. **tldraw SDK APIs evolve** — before implementing
> the sync layer (ROADMAP Phase 3), verify the exact current API against
> <https://tldraw.dev/docs/sync>; treat the code skeletons here as shape, not gospel.

---

## 1. The dominant constraint

Real-time CRDT/sync backends are **server-authoritative and require one persistent process per
room**. Stateless serverless functions (Vercel Functions) terminate after responding and
**cannot host the WebSocket** ([Vercel KB](https://vercel.com/kb/guide/do-vercel-serverless-functions-support-websocket-connections),
[Ably](https://ably.com/topic/ai-stack/websockets-on-vercel-why-serverless-functions-cant-host-them)).

⟹ **Two processes, always:** a Next.js **web app** (serverless-friendly) and a **persistent
sync server** (long-lived Node process). They share one Postgres database and one codebase.

## 2. System overview

```
┌──────────────────────── Browser (collaborator) ────────────────────────┐
│  Next.js App Router UI                                                   │
│   ├─ /boards            board list (Server Component + Drizzle)          │
│   └─ /board/[id]        <BoardCanvas/>  →  <Tldraw store={syncStore}/>   │
│                                   │ useSync()                            │
└───────────────────────────────────┼─────────────────────────────────────┘
                                     │  WebSocket  (wss://sync/connect/:id)
                                     ▼
┌──────────────── Sync server (persistent Node process) ──────────────────┐
│  ws server → one TLSocketRoom per board id (lazy-loaded, ref-counted)    │
│   • broadcasts diffs to peers (conflict-free merge)                      │
│   • relays presence (cursors/selection)                                  │
│   • load(id):   read snapshot from Postgres → init room                  │
│   • onChange:   debounced persist snapshot → Postgres                    │
│   • onEmpty:    final persist, then evict room                           │
└───────────────────────────────┬─────────────────────────────────────────┘
                                 │ Drizzle (node-postgres)
                                 ▼
┌──────────────────────────── PostgreSQL ─────────────────────────────────┐
│  boards (metadata)   ·   board_snapshots (canvas state, jsonb)           │
└─────────────────────────────────────────────────────────────────────────┘
        ▲                                            ▲
        └──────────── Next.js API routes ────────────┘
              (boards CRUD via Drizzle — NOT realtime)
```

**Two data paths, by design:**
- **Metadata** (board list, create/rename/delete) → Next.js API routes → Drizzle → Postgres.
- **Canvas state** (live edits) → sync server → Postgres. The web app never writes canvas state directly.

## 3. Components

### 3.1 Web app (`app/`, `components/`, `lib/`)
Next.js App Router + TypeScript.
- `app/boards/` — board list (Server Component reads via Drizzle).
- `app/board/[id]/` — board page; renders `<BoardCanvas boardId/>` (a Client Component).
- `app/api/boards/` — REST handlers: `POST` create, `GET` list, `PATCH` rename, `DELETE`.
- `components/BoardCanvas.tsx` — `'use client'`; wires `useSync({ uri })` → `<Tldraw store={store} userInfo={…}/>`.
- `lib/db/` — Drizzle schema + client (shared with the sync server).
- `lib/identity.ts` — local display name + color (localStorage), fed to tldraw `userPreferences`.

### 3.2 Sync server (`server/sync-server.ts`)
A standalone long-lived process (run with `tsx` in dev, compiled in prod).
- A `ws` WebSocket server; route `/connect/:boardId`.
- A `Map<boardId, TLSocketRoom>` of live rooms, lazily created, reference-counted by socket.
- **Persistence adapter** (`server/persistence.ts`): `loadSnapshot(boardId)` / `saveSnapshot(boardId, snapshot)` over Drizzle. tldraw's `RoomSnapshot` is JSON → stored as **`jsonb`** (contrast: a Yjs backend would store **binary `bytea`** — see ADR-0001).
- Debounce persistence (~1–2 s after last change, AC-5.1); always persist on room eviction (AC-5.2).
- `/healthz` endpoint; structured logs.

Skeleton (verify against live tldraw docs before relying on it):
```ts
// server/sync-server.ts (shape only)
import { TLSocketRoom } from '@tldraw/sync-core'
import { loadSnapshot, saveSnapshot } from './persistence'

const rooms = new Map<string, { room: TLSocketRoom; dirty: boolean }>()

async function getRoom(boardId: string) {
  let entry = rooms.get(boardId)
  if (!entry) {
    const snapshot = await loadSnapshot(boardId) // null → fresh room
    const room = new TLSocketRoom({
      initialSnapshot: snapshot ?? undefined,
      onDataChange: () => scheduleSave(boardId), // debounced
    })
    entry = { room, dirty: false }
    rooms.set(boardId, entry)
  }
  return entry.room
}
// on WS connect: room.handleSocketConnect({ sessionId, socket })
// on room empty: await persist(); rooms.delete(boardId)
```

### 3.3 Database (PostgreSQL via Drizzle)
See §4. One database, two writers (web app for metadata, sync server for snapshots) — disjoint tables, no write contention.

## 4. Data model (Drizzle)

```ts
// lib/db/schema.ts (target shape)
import { pgTable, text, timestamp, jsonb, integer } from 'drizzle-orm/pg-core'

export const boards = pgTable('boards', {
  id:           text('id').primaryKey(),               // nanoid(21) — also the room id
  name:         text('name').notNull().default('Untitled board'),
  createdAt:    timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt:    timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  lastOpenedAt: timestamp('last_opened_at', { withTimezone: true }),
})

export const boardSnapshots = pgTable('board_snapshots', {
  boardId:       text('board_id').primaryKey()
                   .references(() => boards.id, { onDelete: 'cascade' }),
  snapshot:      jsonb('snapshot').notNull(),          // tldraw RoomSnapshot (JSON)
  schemaVersion: integer('schema_version').notNull().default(1),
  updatedAt:     timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
```

- **Identity is client-side** for the MVP (localStorage name/color → tldraw presence). No users table.
- **Board ownership** is implicit (capability-URL model, AC-6.2). A `sessions`/`users` table is a
  post-MVP concern (ADR-0002 lists it as deferred).
- Migrations are generated by `drizzle-kit` into `drizzle/` and applied with `npm run db:migrate`.

## 5. Key flows

### 5.1 Open a board (happy path)
1. Browser → `GET /board/{id}` (Next.js). Server Component loads board metadata via Drizzle; if
   missing → 404 view (AC-1.5). Updates `last_opened_at`.
2. `<BoardCanvas>` mounts, calls `useSync({ uri: ${SYNC_URL}/connect/{id} })`, opens the WebSocket.
3. Sync server `getRoom(id)`: cache miss → `loadSnapshot(id)` from Postgres → new `TLSocketRoom`.
4. Server sends current state; client renders. Edits now flow bidirectionally and merge conflict-free.
5. `onDataChange` schedules a debounced `saveSnapshot` (AC-5.1).
6. Last socket closes → final persist → evict room (AC-5.2).

### 5.2 Concurrent edit & convergence (AC-3.1, AC-3.2)
Each client applies edits optimistically and sends diffs; the server is authoritative, merges,
and rebroadcasts. All clients converge to identical state; no manual conflict resolution.

### 5.3 Reconnect (AC-3.3, AC-3.4)
On WS drop the client shows "reconnecting", buffers local changes, and on reconnect resyncs and
flushes buffered changes. The sync store handles the reconciliation; the UI just reflects status.

## 6. Identity, sharing & security
- **Identity:** anonymous; `{ id, name, color }` in localStorage; supplied to tldraw `userPreferences`
  for cursors/presence (AC-6.1).
- **Sharing:** the unguessable board id in the URL is the capability (AC-6.2/6.3). MVP threat model
  = "unguessable link"; documented as a known limitation in ADR-0001.
- **Hardening:** sync server validates `boardId` format and that the board exists; bounds message
  and snapshot size; basic per-IP connection rate limiting; API routes are CSRF-safe; the
  `DATABASE_URL` and any secrets live only server-side (never shipped to the client).
- **Future auth hook:** Next.js can mint a short-lived signed *join token* the client presents to
  the sync server. Out of scope for the MVP; the seam is noted so it can be added without rework.

## 7. Deployment topology

| Process | Local dev | Production target |
| --- | --- | --- |
| Web app | `next dev` on `:3000` | Vercel (or any Node host) |
| Sync server | `tsx server/sync-server.ts` on `:5858` | **Persistent** host: Railway / Render / Fly.io / Cloudflare Durable Objects |
| Postgres | `docker compose up -d db` (`:5432`) | Neon / Supabase / managed Postgres |

`npm run dev` runs the web app and sync server together (concurrently). Env wiring in `.env.example`:
`DATABASE_URL`, `SYNC_PORT`, `NEXT_PUBLIC_SYNC_URL`.

> **Do not** attempt to host the sync server on Vercel Functions (§1). Cloudflare Durable Objects
> are an option despite the "serverless" label because they are *stateful/persistent*.

## 8. Scaling notes (post-MVP, informational)
- One board = one room = one process object. Multiple sync instances require **sticky routing**
  by board id (so all clients of a board hit the same instance). The MVP runs a single instance.
- tldraw snapshots are whole-document; for very large boards consider incremental persistence
  later. Not an MVP concern.

## 9. Testing seams (how this design stays verifiable)
- **Pure logic** (persistence debounce, id generation, schema mapping) → Vitest unit tests.
- **API routes** (boards CRUD) → integration tests against a test database.
- **Realtime & presence** → **Playwright two-browser-context** E2E (the only reliable way to assert
  multiplayer; also required because Vitest can't test async Server Components). See
  `docs/CONVENTIONS.md` → Testing.
