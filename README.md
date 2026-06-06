# Board — collaborative real-time whiteboard (MVP)

A Miro-like whiteboard: infinite canvas, shapes, sticky notes, multiplayer live cursors, CRDT-style
sync. **Next.js (App Router) + TypeScript + PostgreSQL**, canvas via **tldraw**, multiplayer via
**tldraw sync**. Built autonomously by Claude Code, spec-first.

> **Status:** MVP feature-complete through Phase 5 (boards, multiplayer canvas, live presence,
> persistence, security/observability hardening). Phase 6 is release readiness. The source of truth
> for scope is `docs/PRD.md`; the build plan and per-task status live in `docs/ROADMAP.md`.

---

## Quick start (local)

Prerequisites: **Node 20+**, **Docker** (for Postgres), npm.

```bash
cp .env.example .env.local        # local defaults work as-is; adjust if needed
docker compose up -d db           # local Postgres on :5432
npm install
npm run db:migrate                # apply Drizzle migrations
npm run dev                       # web :3000  +  sync server :5858 (concurrently)
```

Then open <http://localhost:3000>, create a board, and **open its link in two browser windows** —
edits, cursors, and the presence roster sync live between them. This is the human walkthrough behind
PRD §6 Definition of Done: start Postgres, `npm run dev`, two windows on one board link, collaborate
live.

### How it runs (two processes, one database)

Board is **two long-lived processes** sharing one Postgres. `npm run dev` starts both via
`concurrently`. The sync server is the **only** writer of canvas state; the web app only reads board
metadata and renders (see `docs/ARCHITECTURE.md` §1).

```
Browser ─(HTTP / RSC)→ Next.js web app (:3000) ─(Drizzle)→ Postgres   ← board metadata
   │
   └──(WebSocket)────→ Sync server (:5858) ─────(Drizzle)→ Postgres   ← canvas snapshots
```

The browser opens `NEXT_PUBLIC_SYNC_URL` + `/connect/<boardId>` to the sync server; the sync server
keeps one tldraw `TLSocketRoom` per board, merges every client's diffs, rebroadcasts to all
sessions, and debounce-persists the document snapshot to Postgres `jsonb`. Presence (cursors,
selection, roster) is **ephemeral** and never persisted.

---

## Commands

```
npm run dev          # web (:3000) + sync (:5858) together (concurrently)
npm run dev:sync     # just the sync server (tsx watch)
npm run build        # next build (production web bundle)
npm run start        # next start — serve the built web app (prod; needs `npm run build` first)
npm run start:sync   # run the sync server (no watch; the prod sync entrypoint)
npm run verify       # typecheck + lint + unit/component/API tests  ← the commit gate; must be green
npm run typecheck    # tsc --noEmit
npm run lint         # biome check .          (lint:fix / format to auto-apply)
npm run test         # vitest run (unit/component/API)
npm run test:e2e     # playwright (two-context multiplayer, presence, persistence, reconnect)
npm run db:generate  # drizzle-kit generate (new migration from lib/db/schema.ts)
npm run db:migrate   # drizzle-kit migrate  (apply migrations)
npm run db:push      # drizzle-kit push     (dev-only schema sync)
npm run db:studio    # drizzle-kit studio   (browse the DB)
npm run verify:db    # DB-gated integration checks (needs a running Postgres)
```

> There is no separate web `start` beyond `npm run start` (which is `next start`); if you prefer not
> to add the script in a fork, the equivalent is `npx next start`. The sync server has no build step —
> `tsx` runs the TypeScript entrypoint directly in production via `npm run start:sync`.

---

## Deployment — split: web vs sync vs db

The three components deploy **separately**, because the sync server must be a **persistent process**
holding in-memory tldraw rooms and long-lived WebSockets — it **cannot** run on Vercel serverless
functions (`docs/ARCHITECTURE.md` §1).

| Component | What it is | Where it fits | Build / run |
| --- | --- | --- | --- |
| **Web app** | Next.js (App Router) | Vercel (or any Next host) | `npm run build` → `npm run start` (`next start`) |
| **Sync server** | persistent `ws` + `TLSocketRoom` process | Railway / Render / Fly (a host that keeps a process alive) | `npm run start:sync` |
| **Database** | PostgreSQL | Neon / Supabase / any managed Postgres | apply `npm run db:migrate` once |

### Production gotchas (Phase 5 hardening)

These come from the sync handshake hardening (`docs/decisions/0017-sync-security.md`) — get them
wrong and multiplayer silently fails:

- **`ALLOWED_ORIGINS` must include the web app's public origin.** WebSockets bypass the same-origin
  policy, so the sync server rejects any handshake whose `Origin` is present but not allow-listed
  with **HTTP 403**. If `useSync` connections are refused 403 in prod, this is almost always the
  cause. Default (unset) is `http://localhost:3000`, so production **must** set it.
- **`NEXT_PUBLIC_SYNC_URL` must use `wss://`** in production (TLS). A served-over-HTTPS web app
  cannot open an insecure `ws://` socket. Point it at the sync server's public host,
  e.g. `wss://sync.example.com`.
- **Set `SYNC_TRUST_PROXY=1` when the sync server sits behind a TLS-terminating proxy**
  (Railway/Render/Fly all do). It tells the server to honor `x-forwarded-for` for the per-IP rate
  limit; leave it `0` otherwise, or a client could forge the header and defeat the limit.
- **Liveness:** the sync server answers `GET /healthz` → `200 ok` (NFR-6). Point your platform's
  health check at it.
- **One database, both processes.** Web and sync share the same `DATABASE_URL`; run
  `npm run db:migrate` against it once before first boot.

---

## Environment variables

Copy `.env.example` → `.env.local` for local dev. Every variable is documented inline in
`.env.example`; the load-bearing ones:

| Variable | Used by | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | web + sync | Postgres connection string (both processes share it). |
| `NEXT_PUBLIC_SYNC_URL` | web (browser) | Public `ws://`/`wss://` origin of the sync server the browser connects to. **`wss://` in prod.** |
| `ALLOWED_ORIGINS` | sync | CSV of web origins allowed to open a sync WebSocket; a present-but-disallowed `Origin` is refused **403**. |
| `SYNC_TRUST_PROXY` | sync | `1` only behind a trusted TLS-terminating proxy (honor `x-forwarded-for`); `0` otherwise. |
| `SYNC_PORT` | sync | Port the sync server listens on (default `5858`). |
| `PORT` | web | Port the Next.js app listens on (default `3000`). |
| `SYNC_LOG_LEVEL` | sync | Structured-log verbosity: `debug`\|`info`\|`warn`\|`error` (default `info`). |
| `SYNC_RATE_LIMIT` / `SYNC_RATE_LIMIT_WINDOW_MS` | sync | Per-IP new-connection rate limit (default 120 / 60000ms). |

`SYNC_DEBUG=1` exposes a `GET /debug/rooms` test seam on the sync server; it is **off by default and
must stay off in production**.

---

## Repository map

| Path | What |
| --- | --- |
| `docs/PRD.md` | Requirements + EARS acceptance criteria (source of truth) |
| `docs/ARCHITECTURE.md` | Design: two-process topology, data model, flows |
| `docs/ROADMAP.md` | Phased, agent-sized build plan with verification gates |
| `docs/CONVENTIONS.md` | Standards, testing strategy, Definition of Done |
| `docs/decisions/` | ADRs (why tldraw sync; the sync-security handshake; observability) |
| `CLAUDE.md` / `AGENTS.md` | Agent operating manual |
| `server/sync-server.ts` | The persistent sync process (WebSocket + `/healthz`) |
| `lib/db/schema.ts` | The single Drizzle schema source |
| `.claude/workflows/` | SDLC workflows: `/sdlc`, `/build-feature`, `/review` |

---

## Built autonomously (auto mode + ultracode)

This repo is built end-to-end by Claude Code, spec-first. To drive the build yourself:

1. **Enable auto mode** (user-level — a repo can't grant itself auto mode): `Shift+Tab` → **Auto**,
   or set `{ "permissions": { "defaultMode": "auto" } }` in `~/.claude/settings.json`.
2. **Enable ultracode**: `/effort ultracode` (or the word `ultracode` in a request).
3. **Run the SDLC**: `/sdlc Phase 6`, or a single task with `/build-feature T6.2`.
4. **Watch progress** with `/workflows`; review the diff with `/review`.

Every commit passes the `npm run verify` gate (typecheck + lint + tests). Auto mode and the broad
allow-list belong in **your** `~/.claude/settings.json` — see `docs/AUTONOMY.md` for a ready-to-paste
user-level snippet.
