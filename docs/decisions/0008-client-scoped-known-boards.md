# ADR-0008 — The board list is scoped to the client's "known boards"

**Status:** Accepted · **Date:** 2026-06-06 · **Refines:** AC-1.2, ARCHITECTURE §6 · **Found by:** Phase 1 `/review`

## Context

The first Phase 1 implementation rendered `/boards` and `GET /api/boards` from an **unconditional
global** `SELECT * FROM boards`. The adversarial phase review flagged this as a confirmed **major**
issue on two grounds:

1. **Security (capability-URL model).** The MVP's only access control is the unguessable board id:
   "*the unguessable board id in the URL is the capability*" (ARCHITECTURE §6); "*the unguessable id
   is the only credential needed to join*" (AC-6.2). A global list hands **every** board's id to
   **every** visitor — anyone could enumerate all ids and then open / rename (`PATCH`) / delete
   (`DELETE`) any board. That defeats the entire threat model; `nanoid(21)` unguessability (NFR-4)
   becomes moot if the ids are published.
2. **Spec wording.** AC-1.2 says list "*that **user's known** boards*", not a global directory.

With **no users table** (capability-URL model, ARCHITECTURE §4 — a `users`/`sessions` table is
explicitly deferred), the server *cannot* scope by owner. So "known boards" must be derived from the
**client**.

## Decision

A user's "known boards" = **the board ids this browser has created or opened**, tracked in
`localStorage` (`lib/boards/known.ts`, key `board:known:v1`). The list is scoped to them end-to-end:

- **`lib/boards/known.ts`** — pure, SSR-safe add/remove/get over an injected `Storage` (same pattern
  as `lib/identity.ts`); ids validated with `boardIdSchema`, deduped, capped (NFR-4).
- **`GET /api/boards?ids=a,b,c`** → `listBoardsByIds(db, ids)` returns metadata for **only** those
  ids, MRU-ordered. No `ids` (or only unknown/malformed ones) → `[]`, **never** the whole table. The
  global `listBoards()` remains in the service for server-side/admin/seed/test use but is **not**
  exposed through the API or any page.
- **`/boards`** is a thin shell rendering the `'use client'` `<BoardsView/>`, which reads the known
  ids and fetches `/api/boards?ids=…` client-side. (This is why it is a Client Component, not a
  Server Component reading the DB directly.)
- **Recording known ids:** creating a board (`NewBoardButton`) and opening one
  (`<RegisterKnownBoard>` on the board page, after the `notFound()` guard) both call
  `addKnownBoardId`. So a shared capability link, once opened, joins the visitor's list.

Two related ordering fixes landed with this change (review minors): MRU falls back to **`created_at`**
(not `updated_at`), and `renameBoard` stamps `updated_at` from the **DB clock** — so renaming a
never-opened board no longer reorders it as if it had been opened.

## Consequences

- **Positive:** board ids regain their confidentiality — a visitor only ever sees boards it already
  holds the capability for. Matches AC-1.2's "known boards" wording. No accounts required (MVP).
- **Trade-offs / known limits (accepted for the MVP):**
  - "Known boards" are **per-browser** (localStorage): clearing storage or switching device loses the
    list. That is acceptable — the **capability (the link) is the durable source of truth**; the list
    is a convenience. Boards are never lost, only "forgotten" by that browser.
  - This is **not** authorization: anyone with a board's id can still open/rename/delete it (that *is*
    the capability-URL model). Real per-user ownership/authz is deferred (ARCHITECTURE §6 "Future
    auth hook"; PRD §7).
- **Tests:** scoping is pinned by Vitest (`tests/boards/known.test.ts`, route + service tests asserting
  empty-ids → `[]` and id filtering) and Playwright (`e2e/boards.spec.ts`: a board the browser doesn't
  know is **not** shown; create/rename/delete flows).
- **Reversibility:** if real accounts arrive, `listBoardsByIds(ownedIds)` becomes
  `listBoardsForUser(userId)` server-side; the API shape and `<BoardsView>` barely change.
