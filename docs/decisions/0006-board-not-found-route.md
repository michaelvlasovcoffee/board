# ADR-0006 — Board 404: a minimal Phase-1 board route + a route-scoped not-found view

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T1.5)

## Context

T1.5 delivers AC-1.5: opening `/board/{id}` for an id with no matching board must render a "board
not found" view that returns HTTP 404 — not crash, not 500. Per ARCHITECTURE §5.1 step 1 the board
route is a Server Component that loads board metadata via Drizzle and, when the row is missing,
yields a 404 view.

The complication is a phase boundary. The full canvas board page — `app/board/[id]/page.tsx`
rendering the `'use client'` `<BoardCanvas>` — is **T2.1** (Phase 2). But T1.5 is in Phase 1 and
needs that same file to exist in order to host the existence check and the 404 branch. Two questions
had to be pinned: (1) how much of the board route does T1.5 build, and (2) where the 404 view lives.

## Decision

### 1. T1.5 introduces a MINIMAL `app/board/[id]/page.tsx` — the 404 path only
This is the first time the file exists. T1.5 owns **only** the existence-check + 404 branch:

- Async Server Component, `export const dynamic = "force-dynamic"` (mirrors `app/boards/page.tsx`
  and the API routes — a per-request DB read, never prerendered).
- `await params` (Next 16 route params are async, as in `app/api/boards/[id]/route.ts`).
- Validate the id with the existing `boardIdSchema`, then `getBoard(db, id)`; on **either** a
  malformed id **or** `undefined` call `notFound()` from `next/navigation`.
- The happy path renders a tiny placeholder (board name + a "canvas arrives in Phase 2" note) with
  an explicit `// T2.1:` marker.

T2.1 then **replaces the placeholder** with `<BoardCanvas>` and adds the `last_opened_at` update of
§5.1 step 1, keeping this `notFound()` guard intact. T1.5 deliberately does **not** add the
`last_opened_at` write (it belongs to the real open flow) and stays read-only via `getBoard`.

### 2. A route-scoped `app/board/[id]/not-found.tsx`, not a global `app/not-found.tsx`
Next renders the **nearest** not-found boundary when `notFound()` is called, and responds with HTTP
404. Scoping the view to this route segment gives the board route tailored copy ("Board not found")
and a keyboard-accessible link back to `/boards` (NFR-7), independent of any future app-wide 404
page. A global not-found can still be added later for unmatched routes without touching this one.

### 3. A page visiting a malformed id gets the 404 view — NOT the API's 400
The API item route (`app/api/boards/[id]/route.ts`) distinguishes malformed id (`400`) from
unknown-but-valid id (`404`), because an API client benefits from that signal. A **human** typing or
following a bad `/board/...` URL should not see a raw 400/error — there is no JSON body to return
from a page. So the page routes **both** malformed and unknown ids to the same `notFound()` →
"board not found" view. The malformed case still short-circuits before any DB query (cheap),
matching the API route's validate-before-query ordering.

### 4. New read query `getBoard(db, id): Promise<Board | undefined>` in `lib/boards/service.ts`
No single-board read existed. `getBoard` follows the established db-injectable, server-only CRUD
pattern (ADR-0004): `select().from(boards).where(eq(boards.id, id))`, returning the first row or
`undefined`. It is read-only (no `last_opened_at` side effect — that is T2.1's). Covered two ways:
a mocked-db Vitest unit (found / not-found) in the always-on `verify` lane, and a `DATABASE_URL`-
gated live-Postgres integration case (inserted-row-by-id / absent-id).

## Consequences

- **Testing split (CONVENTIONS §5):** AC-1.5's HTTP-404-and-view behavior is async-RSC + response-
  status, which Vitest cannot cover, so the AC gate is a Playwright spec
  (`e2e/board-not-found.spec.ts`): unknown-well-formed-id → 404 + view, malformed-id → 404 + view
  (no 500), and a delete-then-404 regression for the AC-1.4 clause (a deleted board is just an
  unknown id). The pure, extractable `getBoard` logic is unit-tested in `verify`.
- **No scope creep into Phase 2:** the canvas is untouched; the placeholder is explicitly marked for
  T2.1 to replace. The existing `e2e/boards.spec.ts` "New board → /board/{id}" flow now lands on a
  real (placeholder) page rendering 200 instead of relying on a phantom route.
- **DB hygiene preserved (T1.2 rule):** the e2e regression tracks and deletes any id it creates in
  `afterEach`; nothing truncates the shared dev DB.
- **One foreseeable maintenance point:** when T2.1 lands, it swaps the placeholder body and adds the
  `last_opened_at` update — the `notFound()` existence guard and the not-found.tsx view stay as-is.
