# Board — Roadmap (Tasks)

> The *tasks* artifact: the build plan as **agent-sized, independently verifiable** units.
> Each task names the PRD acceptance criteria it satisfies and the **verification command**
> that proves it. `[P]` = parallel-safe within its phase. **Do not advance a phase until its
> exit gate is green.** Work one feature branch per task; the commit is gated by `npm run verify`.

Legend: `→` depends on · `[P]` parallelizable · `AC-x.y` from `docs/PRD.md`.

---

## Phase 0 — Bootstrap & green baseline
*Goal: a runnable two-process skeleton with a green `npm run verify` to protect from here on.*

- [x] **T0.1 — Scaffold Next.js app.** `npx create-next-app@latest . --typescript --app --tailwind --eslint=false --use-npm`.
  If it refuses on the non-empty dir, scaffold in a temp dir and move files up, **preserving**
  `docs/`, `.claude/`, `.gitignore`, `.git/`. *(Done: Next 16.2.7, scaffolded via temp dir, `src/` flattened to root.)*
- [x] **T0.2 — Install dependencies.**
  - runtime: `tldraw @tldraw/sync @tldraw/sync-core drizzle-orm postgres nanoid ws` *(+ `zod` per CONVENTIONS)*
  - dev: `drizzle-kit @biomejs/biome vitest @vitejs/plugin-react @testing-library/react happy-dom @playwright/test tsx concurrently @types/ws @types/node`
- [x] **T0.3 — TypeScript strict.** Ensure `tsconfig.json` has `"strict": true`, `"noUncheckedIndexedAccess": true`, `"noImplicitOverride": true`; path alias `@/*`.
- [x] **T0.4 — Tooling configs.** `biome.json` (formatter+linter, see CONVENTIONS), `vitest.config.ts` (happy-dom env, react plugin), `playwright.config.ts` (chromium; webServer boots web+sync), `drizzle.config.ts`.
- [x] **T0.5 — package.json scripts** (exact contract the hooks/CI depend on):
  ```json
  {
    "dev": "concurrently -n web,sync -c blue,magenta \"next dev\" \"npm run dev:sync\"",
    "dev:sync": "tsx watch server/sync-server.ts",
    "build": "next build",
    "start:sync": "tsx server/sync-server.ts",
    "typecheck": "tsc --noEmit",
    "lint": "biome check .",
    "lint:fix": "biome check --write .",
    "format": "biome format --write .",
    "test": "vitest run",
    "test:e2e": "playwright test",
    "verify": "npm run typecheck && npm run lint && npm run test",
    "db:generate": "drizzle-kit generate",
    "db:migrate": "drizzle-kit migrate",
    "db:push": "drizzle-kit push",
    "db:studio": "drizzle-kit studio",
    "db:seed": "tsx scripts/seed.ts"
  }
  ```
- [x] **T0.6 — Local Postgres.** `docker-compose.yml` already provides it; `docker compose up -d db`; set `DATABASE_URL` from `.env.example`.
- [x] **T0.7 — Smoke test.** One trivial Vitest test (`tests/smoke.test.ts`) and one Playwright test that loads `/` and asserts the app renders. *(Also asserts sync `/healthz`.)*

**Exit gate:** `npm run verify` green · `npm run dev` boots web (`:3000`) **and** sync (`:5858`) · `npm run test:e2e` smoke passes · initial commit on a feature branch merged to `main`.

> ✅ **Phase 0 complete** (merged to `main`): `verify` green, `npm run dev` boots both processes, Playwright smoke green.

---

## Phase 1 — Data layer & boards CRUD  → Phase 0
*Goal: persist board metadata; create/list/rename/delete; local identity.*

- [x] **T1.1 — Drizzle schema & client** (`boards`, `board_snapshots` per ARCHITECTURE §4) + first migration (`npm run db:generate && npm run db:migrate`). *(Done: schema in `lib/db/schema.ts`, shared server-only client in `lib/db/index.ts`, Zod env in `lib/db/env.ts`; migration `drizzle/0000_wooden_manta.sql` applied & idempotent; schema-shape Vitest in `verify`. See ADR-0003.)*
- [x] **T1.2 — Boards API** (`app/api/boards/...`): `POST` create (nanoid id), `GET` list, `PATCH` rename, `DELETE`. → T1.1. *AC-1.1–1.4*. *(Done: thin route handlers over a db-injectable service `lib/boards/service.ts` + Zod validators `lib/boards/schema.ts`. Per the Phase 1 review (ADR-0008), `GET /api/boards?ids=…` is **scoped** to the caller's known ids via `listBoardsByIds` (no global list — that leaked every capability id); MRU = `COALESCE(last_opened_at, created_at) DESC` with `last_opened_at` written by `touchBoardOpened` on open. Two-layer tests — pure/mocked unit in `verify` + `DATABASE_URL`-gated integration hitting live Postgres (CRUD, FK cascade, scoping, open-order). See ADR-0004/0008.)*
- [x] **T1.3 [P] — Board list UI** (`/boards`): list known boards; "New board" → create → navigate; rename/delete. → T1.2. *AC-1.1–1.4*. *(Done: per ADR-0008 the list is scoped to THIS browser's known boards, so `/boards` is a thin shell rendering the `'use client'` `components/BoardsView.tsx`, which reads known ids from `lib/boards/known.ts` and fetches `GET /api/boards?ids=…` client-side. `NewBoardButton` creates + records the id + navigates (AC-1.1); `RegisterKnownBoard` records a board on open. `BoardList` renders rows (name + last-opened label) with inline rename/delete controls (AC-1.3/1.4). Pure `lib/boards/format.ts` + `known.ts` Vitest-covered; the create/list/rename/delete flow + capability isolation proven by Playwright `e2e/boards.spec.ts`. Server-only/DB boundary kept off the client bundle.)*
- [x] **T1.4 [P] — Local identity** (`lib/identity.ts`): generate/persist `{id,name,color}`; editable. *AC-6.1*. *(Done: pure, framework-agnostic module — a `LocalIdentity` `{id,name,color}` + Zod `identitySchema` whose `color` is constrained to tldraw's 12-color cursor palette `IDENTITY_COLORS` (pinned from `@tldraw/editor`'s `USER_COLORS`). Pure core operates on an injected DOM `Storage` (in-memory stub in tests); SSR-safe wrappers default to `window.localStorage` under versioned key `board:identity:v1`, guard `typeof window`/private-mode, and never throw — corrupt/legacy data regenerates. `id` is an unguessable `nanoid(21)`, immutable; the editable surface is `Partial<Pick<…,'name'|'color'>>`. `LocalIdentity` is a `TLUserPreferences` subset so T2.1 maps it onto `userPreferences`/`userInfo` with no reshaping — the "used for cursor/presence" half lands in Phase 2/4 (AC-4.1). 16 Vitest cases in `verify`. See ADR-0005.)*
- [x] **T1.5 — 404 view** for unknown board id. *AC-1.5*. *(Done: a MINIMAL async Server Component `app/board/[id]/page.tsx` (`force-dynamic`) awaits its params, validates the id with `boardIdSchema`, and on a malformed id OR `getBoard(db,id) === undefined` calls `notFound()` — Next serves HTTP 404 and renders the route-scoped `app/board/[id]/not-found.tsx` 'Board not found' view (heading + link back to `/boards`, NFR-7). New read query `getBoard(db,id): Promise<Board|undefined>` added to `lib/boards/service.ts`, unit-tested with a mocked db in `verify` + a `DATABASE_URL`-gated live-Postgres case. On a valid open the page also calls `touchBoardOpened` (the §5.1 open-flow `last_opened_at` write, pulled forward so AC-1.2 ordering/labels actually work — ADR-0008). The happy path renders a placeholder marked `// T2.1` for the canvas; both malformed and unknown ids surface the same view (a human gets 404, not the API's 400). AC-1.5 gate is Playwright `e2e/board-not-found.spec.ts` (unknown/malformed/deleted → 404 + view). See ADR-0006.)*

**Exit gate:** AC-1.* + AC-6.1 covered by Vitest (logic) + integration tests (API against a test DB) + a Playwright create/list/delete flow. `verify` green.

> ✅ **Phase 1 complete** (merged to `main`). `verify` green (typecheck + Biome + Vitest 111 pass / 14 DB-gated-skip); with `DATABASE_URL` 125 Vitest pass (live-Postgres CRUD, FK cascade, scoped list, open-order); `test:e2e` 9 pass (create/list/rename/delete UI flow, capability isolation, 404 view). Two adversarial `/review` passes run; all confirmed findings fixed (capability-URL leak → client-scoped known boards, ADR-0008; AC-1.2 open-ordering via `touchBoardOpened`).

---

## Phase 2 — Canvas (single-player) + persistence  → Phase 1
*Goal: a working tldraw canvas on a board, state durably persisted to Postgres.*

- **T2.1 — Board page + `<BoardCanvas>`** (`app/board/[id]`, `'use client'`): render `<Tldraw>`; local editing works. *AC-2.1–2.3*
- **T2.2 — Sync server skeleton** (`server/sync-server.ts`): `ws` server, `TLSocketRoom` per id, `/connect/:id`, `/healthz`. → verify tldraw sync API live.
- **T2.3 — Persistence adapter** (`server/persistence.ts`): `loadSnapshot`/`saveSnapshot` (jsonb) via Drizzle; debounced save on change; load on room init. → T1.1, T2.2. *AC-5.1, 5.3*
- **T2.4 — Connect one client** end-to-end: `useSync` ↔ sync server; edits persist; reload restores. *AC-5.3, 5.4*

**Exit gate:** single-client persistence E2E passes (edit → reload → restored; edit → restart processes → restored). `verify` green.

---

## Phase 3 — Real-time multiplayer sync  → Phase 2
*Goal: many clients per board, conflict-free, resilient.*

- **T3.1 — Multi-client room**: broadcast diffs to all sockets; conflict-free convergence. *AC-3.1, 3.2*
- **T3.2 — Reconnect + status**: auto-reconnect; buffer local changes; "reconnecting" UI; resync on reconnect. *AC-3.3, 3.4*

**Exit gate:** Playwright **two-context** suite: user A's shape appears for user B < 200 ms; concurrent edits converge; forced disconnect recovers without loss. `verify` green.

---

## Phase 4 — Presence & live cursors  → Phase 3
*Goal: see who's here and where.*

- **T4.1 — Live cursors** (name + color) broadcast & rendered for peers. *AC-4.1*
- **T4.2 [P] — Presence list** of active collaborators; join/leave updates. *AC-4.2*
- **T4.3 [P] — (nice-to-have) peer selection bounds.** *AC-4.3*

**Exit gate:** two-context E2E asserts cursor propagation and presence join/leave. `verify` green.

---

## Phase 5 — Hardening & polish  → Phase 4
*Goal: meet the NFRs; close edge cases.*

- **T5.1 — Sync security**: validate board id + existence on connect; bound message/snapshot size; per-IP connection rate limit. *NFR-4*
- **T5.2 — Last-user-leave persist** + room eviction. *AC-5.2*
- **T5.3 [P] — Observability**: structured logs (connect/disconnect/persist/errors); `/healthz`. *NFR-6*
- **T5.4 [P] — App chrome a11y + error states** (board not found, share link, rename dialog). *NFR-7, AC-6.2*

**Exit gate:** NFR checks pass; restart-persistence E2E (AC-5.4) and full E2E suite green. `verify` green.

---

## Phase 6 — Release readiness  → Phase 5
*Goal: the MVP is demonstrably done.*

- **T6.1 — Docs**: README run/usage + split-deploy notes (web vs sync vs db).
- **T6.2 — Full adversarial review** (`/code-review` and/or the `review` workflow) on the cumulative diff; fix findings.
- **T6.3 — Perf sanity** against NFR-1/2 (latency, ≥10 concurrent).

**Exit gate:** **PRD §6 Definition of Done** fully met.

---

## How the agent should run a task
1. `git switch -c feat/<task-id>-<slug>`; read the task + its AC + ARCHITECTURE section.
2. **Write the failing test first** (Vitest or Playwright) expressing the AC.
3. Implement the smallest change to pass it; keep edits local-first.
4. `npm run verify` (and `npm run test:e2e` for realtime/UI tasks) until green.
5. Commit (the quality gate runs `verify` automatically); open/merge to `main`.
6. Update `docs/ROADMAP.md` checkboxes and record any decision as a new `docs/decisions/ADR`.
