# ADR-0019 — App chrome a11y + board header (T5.4): the capability share link, a keyboard-accessible rename dialog, and a named board-list landmark

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T5.4)
**Relates to:** ADR-0001 (capability-URL threat model — the unguessable board id is the only credential; the share link is just that id in a URL), ADR-0006 (the 404 'board not found' route view, the error-state half of this task), ADR-0008 (client-scoped known boards, why there is no global board directory), ADR-0013 (the route error boundary + the canvas's own status live region — a second `status` landmark coexisting with the header's), PRD §4 FR-1 (AC-1.3 rename), §4 FR-6 (AC-6.2 share link), §5 NFR-7 (accessibility)

## Context

T5.4 ("App chrome a11y + error states") closes the Phase-5 polish items for the **app chrome** — the
non-canvas UI around tldraw: the board list, the board header, and dialogs. Three concrete gaps:

1. **AC-6.2 (share link)** had no UI. The capability-URL model (ADR-0001/0008) means a board's id *is*
   its share credential, but nothing let a facilitator actually copy a shareable link.
2. **AC-1.3 (rename reflected in the board header)** was only reachable from the `/boards` list. The
   board page header was a bare, read-only `<h1>` (T2.1) — opening a board gave no way to rename it.
3. **NFR-7 (accessibility)** — "keyboard navigation for app chrome (board list, header, dialogs)" — had
   no explicit landmarks/labels on the board list, and there was no dialog at all to make accessible.

The error-state half NFR-7 names ("board not found") already shipped in T1.5/ADR-0006 (a route-scoped
404 view with a keyboard-reachable link back) and the route error boundary in T3.2/ADR-0013; T5.4 does
not re-litigate those — it adds the rename/share chrome and the list a11y, and keeps those error views.

## Decision

### 1. The share link is a pure builder + a clipboard affordance — `lib/boards/share.ts` + `<BoardHeader>`

`buildShareUrl(origin, boardId)` is a **pure, framework-agnostic** function (no DOM/clipboard) so it
lives in the fast `verify` lane. It validates the origin (Zod http(s) URL) and the id (the canonical
`boardIdSchema`) and returns `` `${new URL(origin).origin}/board/${id}` ``. Two deliberate properties:

- **Only the origin is used.** A caller passing `window.location.href` (which carries the current
  `/board/…` path, query, hash) still yields a clean `/board/<id>` — `new URL(origin).origin` strips
  everything but scheme/host/port. The id is the *only* credential; nothing else leaks into the link.
- **It throws on a malformed id or non-http(s) origin** rather than producing a junk link — a
  misconfiguration fails loudly, not silently.

The browser surface lives in `<BoardHeader>`: a "Copy link" button calls
`buildShareUrl(window.location.origin, boardId)`, writes it to `navigator.clipboard`, and announces
success in a **polite live region**. Reading the origin at click time (not render) keeps the component
SSR-safe (no `window` during render → no hydration mismatch).

### 2. `<BoardHeader>` replaces the bare `<h1>` and owns rename + copy (a `'use client'` chrome component)

The board page (`app/board/[id]/page.tsx`, a Server Component) now renders
`<BoardHeader boardId name={board.name} />` instead of the inline `<h1>`. The header:

- **Seeds the name from the server prop into local state**, so a successful rename updates the heading
  **immediately** (AC-1.3 "reflect it in the board header") with no reload/round-trip.
- **Talks to the server ONLY over `fetch`** (`PATCH /api/boards/{id}`) — it never imports `lib/db` or
  the boards service, keeping the server-only/DB boundary intact (CONVENTIONS §4), exactly like
  `NewBoardButton`/`BoardsView`.

### 3. The rename **dialog** is the NFR-7 keyboard contract

Rather than reuse the list's inline-input pattern, the header opens a proper **modal dialog**, because
NFR-7 explicitly names "dialogs" and a dialog is the higher-bar a11y surface:

- `role="dialog"` + `aria-modal="true"` + `aria-labelledby` (a `useId()` title) — the
  screen-reader/keyboard contract for a modal.
- **Focus is moved into the name input on open** (and the text selected), so a keyboard user types
  immediately and the focus context is the dialog, not the page behind it.
- **Focus is TRAPPED inside the dialog.** A `document`-level `keydown` handler intercepts `Tab` /
  `Shift+Tab` and wraps focus at the edges (last → first, first → last) using a narrow
  focusable-elements selector that excludes `[disabled]` controls (so focus never parks on the inert
  Save/Cancel buttons mid-rename). `aria-modal="true"` promises assistive tech the rest of the page is
  inert; the trap enforces that promise for keyboard users too — focus can never reach the controls or
  canvas behind the modal. (Hand-rolled with native DOM APIs — **no dependency**, per CLAUDE.md.)
- **Focus is RESTORED to the trigger on close.** The parent passes a ref to the "Rename" button; the
  dialog's mount effect captures it and its cleanup returns focus there on unmount — so closing via
  Escape, Cancel, **or** a successful save returns the keyboard user to where they opened the dialog
  instead of dumping them at document start (WCAG 2.4.3). Using a ref (not `document.activeElement`)
  makes restoration deterministic regardless of what held focus when the dialog opened.
- **Escape closes it** via the same `document`-level `keydown` listener (works regardless of which
  element inside the dialog holds focus, and is removed on unmount); a Cancel button closes it by pointer.
- The backdrop is a **non-interactive** static element (no click handler) so it needs no role/tabIndex
  and triggers no Biome a11y rule — closing is via Escape or Cancel, the keyboard-complete paths.
- Empty/unchanged submits **no-op + close** (never an empty or duplicate PATCH).

The trap + restore are hand-rolled with native DOM APIs (no focus-trap library) so the keyboard
contract NFR-7 names for dialogs is fully met without adding a dependency (CLAUDE.md). The dialog is
keyboard-operable and focus-correct end to end (open → trap → type → Enter/Escape → focus returns).

### 4. The board list becomes a **named navigation landmark** with per-board control labels

`<BoardList>` now wraps its `<ul>` in `<nav aria-label="Your boards">` — a named landmark assistive tech
can jump to. Each row's **Rename/Delete** controls get an `aria-label` that **names the board**
(`"Rename Roadmap"`, `"Delete Roadmap"`) so a screen-reader user knows *which* board a control acts on
(the visible label stays the concise "Rename"/"Delete"). The existing open link already carries the
board name as its accessible name. No behaviour changed — purely additive labelling — so the existing
`list-view.test.tsx` contract is untouched.

### 5. Two `status` live regions coexist — assert on text, not the role alone

The board page now has **two** `role="status"` live regions: the canvas's reconnecting announcer
(`<BoardCanvas>`, ADR-0013) and the header's copy-confirmation. Both are `<output>` (which has an
**implicit** `role="status"` — so we drop the redundant explicit `role`, per Biome `noRedundantRoles`).
The e2e share-link spec therefore targets the copy region by its **text** (`/copied/i`), not by the role
alone, to avoid a strict-mode multiple-match. This is a test-targeting detail, recorded so a future
reader doesn't "consolidate" the two regions — they belong to different components with different copy.

## Consequences

- **AC-6.2 met:** "Copy link" produces `<origin>/board/<id>` (the unguessable id the only credential),
  proven by `e2e/share-link.spec.ts` — it reads the clipboard back AND drives a **fresh browser context**
  (a collaborator with no prior knowledge) to that exact URL, landing on the board (also exercises
  AC-6.3 admit-anyone). Unit-covered by `tests/boards/share.test.ts` (origin normalisation + id/origin
  validation).
- **AC-1.3 met from the board header:** `e2e/board-rename.spec.ts` renames via the keyboard-driven
  dialog, asserts the heading reflects it immediately AND after a reload (durably persisted), and that
  Escape closes without renaming (verified via the API that the name didn't change). Component contract
  in `tests/board/board-header.test.tsx` (dialog a11y attrs, focus, PATCH body, heading update).
- **NFR-7 advanced for the chrome:** the rename dialog is a labelled, Escape-closable modal that
  **traps Tab/Shift+Tab inside itself and restores focus to its trigger on close** (the full keyboard
  contract NFR-7 names for dialogs); the board list is a named landmark with board-naming control
  labels (`tests/board/board-list-a11y.test.tsx`). The trap + restore are exercised by
  `tests/board/board-header.test.tsx` (Tab/Shift+Tab wrap + focus-return on Escape/Cancel/save) and by
  `e2e/board-rename.spec.ts` in a real browser. The 'board not found' (ADR-0006) and route error
  (ADR-0013) views — the error-state half of NFR-7 — remain keyboard-reachable and are unchanged.
- **No new dependency, no new `any`, no server/DB boundary crossed:** the header is a thin `fetch`
  client; `lib/boards/share.ts` is pure. `verify` green (244 unit pass / 27 DB-gated-skip); the new and
  regressed e2e specs (rename, share-link, boards, board-not-found, board-canvas) all green.
- **Deferred (out of scope, recorded):** a focus-trap *library* (the trap/restore are hand-rolled with
  native DOM APIs — no dependency), a generic reusable dialog primitive, and toast UI — none are
  required by AC-6.2/AC-1.3/NFR-7 for the MVP.
