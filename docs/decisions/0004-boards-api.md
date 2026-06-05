# ADR-0004 — Boards API: shape, id minting & two-layer test strategy

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T1.2)

## Context

T1.2 builds the board-metadata write path of ARCHITECTURE §2 ("two data paths"): the web app
owns board CRUD via Next.js API routes → Drizzle → Postgres; it never touches canvas state (that
is the sync server's job, Phase 2). It must satisfy AC-1.1–1.4 at the JSON-API level.

Two tensions had to be resolved before coding:

1. **Verify lane vs. a real DB.** The commit gate (`npm run verify`) runs Vitest with **no**
   `DATABASE_URL` and **no** servers (ADR-0003), yet CONVENTIONS §5 wants API routes
   integration-tested against a real database. A naive "import a route handler, it touches `db`"
   test would either break the connection-less lane or require a live DB on every commit.
2. **Where validation and id minting live**, given CONVENTIONS §2 (validate all external input
   with Zod; no `any`) and NFR-4 (unguessable ≥21-char id).

## Decision

### REST shape & status codes
- `POST   /api/boards`      → create. Mint `id = nanoid(21)`; insert `{id, name?}` (DB default
  `'Untitled board'` when `name` omitted). **201** + the board row.
- `GET    /api/boards`      → list, **200** + `Board[]`, most-recently-opened first.
- `PATCH  /api/boards/[id]` → rename. **200** + updated board · **404** unknown id · **400**
  malformed id / invalid body.
- `DELETE /api/boards/[id]` → delete. **204** · **404** unknown id · **400** malformed id. The
  `board_snapshots` FK is `ON DELETE CASCADE`, so the persisted canvas state goes with it (AC-1.4).

### Id minting (NFR-4)
`newBoardId()` wraps `nanoid()` (defaults to 21 url-safe chars) in `lib/boards/schema.ts`. The
length is asserted in exactly one unit test so a future `nanoid(customLength)` regression below 21
fails fast.

### MRU ordering (AC-1.2)
`ORDER BY COALESCE(last_opened_at, updated_at) DESC`. Never-opened boards have a NULL
`last_opened_at`; a naive `ORDER BY last_opened_at DESC` would bury brand-new boards. COALESCE lets
opened boards float by open time while never-opened boards fall back to recency. `last_opened_at`
is actually written on board open in Phase 2 (ARCHITECTURE §5.1); for now ordering leans on
created/updated time. The COALESCE fallback is asserted in the integration test.

### Three-layer test strategy (reconciles ADR-0003 with CONVENTIONS §5)
1. **Verify-safe service/schema layer (always runs):** route logic is extracted into a thin,
   db-injectable service (`lib/boards/service.ts` — `createBoard`/`listBoards`/`renameBoard`/
   `deleteBoard`, each taking a `db` handle) plus pure Zod validators + `newBoardId()`
   (`lib/boards/schema.ts`). These get pure/mocked unit tests (`tests/boards/schema.test.ts`,
   `tests/boards/service.test.ts`) that run in `verify` with no DB.
2. **Verify-safe route-handler layer (always runs):** `tests/boards/api.route.test.ts` invokes the
   **real route handlers** with the service **mocked** (`vi.mock("@/lib/boards/service")`), so no row
   ever reaches Postgres. This is the deterministic commit-gate coverage of every AC's HTTP contract:
   AC-1.1 (201 create + the POST 400 invalid-body / malformed-JSON branches), AC-1.2 (200 list),
   AC-1.3 (200/404/400 rename), AC-1.4 (204/404/400 delete). It pins the adapter wiring the
   service/schema unit tests cannot reach: status codes, Zod→400, missing-row→404, and the
   `parseJsonBody` catch→`{}` fallback. **Mutation-checked**: flipping any status code or the 404
   mapping turns these tests red.
3. **Integration layer (opt-in):** `tests/boards/api.int.test.ts` invokes the real route handlers
   against the live Postgres on :5432, guarded by `describe.skipIf(!process.env.DATABASE_URL)` so the
   connection-less verify lane skips it while local/CI runs (with `DATABASE_URL` set) exercise real
   CRUD + the FK cascade. Each test mints fresh ids and cleans up **only its own rows** — never
   `db:reset`/truncate (CONVENTIONS §6; those commands are deny-listed).

The route handlers (`app/api/boards/route.ts`, `app/api/boards/[id]/route.ts`) stay **thin
adapters**: parse Request → Zod-validate → call service → shape Response + status. The adapter wiring
is fully covered by layer 2 in `verify`; the DB-touching truth (real CRUD + FK cascade) is confirmed
by layer 3 when a database is reachable.

### CSRF posture (NFR-4)
Mutations are POST/PATCH/DELETE (never GET). The MVP relies on same-origin + JSON `Content-Type`
for baseline CSRF safety; full CSRF hardening is a Phase 5 concern, noted here so it is not
forgotten.

## Scope note

T1.2 closes the **JSON-API** half of AC-1.1–1.4. The on-screen halves land later: navigation to
`/board/{id}` and the rendered board list (T1.3), and the `/board/{id}` → 404 *view* (AC-1.5 / T1.5).
The Phase-1 exit gate also wants a Playwright create → list → delete flow; it depends on the
`/boards` UI and lands with T1.3 — flagged in the T1.2 PR for the gate owner to wire in.

## Consequences

- The service is reusable by T1.3's Server Component (list) without going through HTTP if desired.
- Every AC's HTTP status contract (201/200/204 + 400/404) is now asserted in the **always-on**
  `verify` lane via the service-mocked route-handler tests, so a regression in any board route
  (wrong status, broken 404 mapping, dropped Zod→400, broken `parseJsonBody` fallback) fails the
  commit gate even on a machine/CI with no `DATABASE_URL`. The opt-in integration lane remains the
  only place real CRUD + the FK cascade + the MRU `COALESCE` SQL are exercised against Postgres.
- Integration tests share the dev DB (no separate test DB is configured, and `db:reset`/`db:drop`
  are forbidden). Self-cleanup keeps the DB tidy; whether a dedicated test schema/DB (and CI that
  provisions one to make the integration lane non-optional) is warranted is a noted follow-up.
- Keeping handlers thin means the bulk of behaviour is covered by the always-on unit + route-handler
  lanes, with the DB-touching truth confirmed by the opt-in integration lane.
