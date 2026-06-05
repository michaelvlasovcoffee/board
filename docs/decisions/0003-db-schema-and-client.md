# ADR-0003 — Drizzle schema source & shared server-only client

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T1.1)

## Context

T1.1 creates the data-layer substrate per ARCHITECTURE §4: the `boards` and `board_snapshots`
tables plus the Drizzle client. CONVENTIONS §4 requires a **single** schema source imported by
**both** the web app (metadata via API routes / RSC) and the persistent sync server (canvas
snapshots). Three concrete choices needed pinning so later phases build on a stable contract:

1. Which driver/client construction to use, given the client is imported in two very different
   runtimes (Next.js serverless + a long-lived `tsx` Node process).
2. How to keep `lib/db` importable in the `npm run verify` unit lane, which runs **no** servers and
   has **no** `DATABASE_URL`, without weakening production validation (CONVENTIONS §1, §2).
3. Confirming the `snapshot` column storage type.

## Decision

- **Schema is the sole source** in `lib/db/schema.ts` (CONVENTIONS §4/§6). Migrations are
  generated into `drizzle/` via `db:generate` and applied with `db:migrate`; the generated SQL is
  never hand-edited and is committed alongside its `meta/` snapshot.
- **Driver:** `drizzle-orm/postgres-js` over the installed `postgres` package (matches deps and
  ARCHITECTURE §7). Inferred row types (`$inferSelect`/`$inferInsert`) are exported for reuse.
- **Env validation with Zod** (`lib/db/env.ts`, `parseDatabaseUrl`): `DATABASE_URL` must be a
  non-empty `postgres://`/`postgresql://` string (CONVENTIONS §2 — never trust env). It is a pure,
  unit-tested function.
- **Lazy, server-only client** (`lib/db/index.ts`): `export const db` is a `Proxy` that constructs
  the postgres-js connection (and runs env validation) only on **first query-method access**. This
  makes module import side-effect-free, so `lib/db` is safe to import in the connection-less
  `verify` lane, while production/integration still validate `DATABASE_URL` the instant a query
  runs. The module is documented **server-only** and must never be imported from a `'use client'`
  component (NFR-4: `DATABASE_URL` must not reach the browser bundle). `server-only` is not added
  as a hard guard because it throws under Vitest; the convention + lazy import achieve the same end
  without breaking the unit lane.
- **`snapshot` is `jsonb`** (not `bytea`): tldraw's `RoomSnapshot` is JSON (ADR-0001). The schema
  test asserts this explicitly so a future regression to `bytea` fails fast.
- **FK `board_snapshots.board_id → boards.id ON DELETE CASCADE`** so deleting a board removes its
  persisted canvas state (enables AC-1.4 in T1.2/Phase 2).

## Scope note

T1.1 owns **no** user-facing `AC-*` by itself — it is enabling infrastructure. AC-1.1–1.4 are
closed by T1.2 (Boards API, integration tests against a test DB); AC-5.1/5.3 by Phase 2
persistence. T1.1's DoD is the schema/client contract + a clean, idempotent first migration, all
covered by connection-less Vitest introspection tests inside `npm run verify`.

## Consequences

- Live-DB round-trips are deliberately **out** of the `verify` lane; they land in T1.2 integration
  tests and Phase 2 E2E. The unit tests here pin the schema shape via `getTableConfig` only.
- The lazy proxy means a misconfigured `DATABASE_URL` surfaces on first query, not at import — an
  acceptable trade for a `verify`-safe, side-effect-free module.
