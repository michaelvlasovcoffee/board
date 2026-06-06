# ADR-0009 — `<BoardCanvas>`: a local-first tldraw canvas (sync deferred to T2.4)

**Status:** Accepted (§1 superseded by ADR-0011 in T2.4) · **Date:** 2026-06-06 · **Deciders:** autonomous build (T2.1)

## Context

T2.1 delivers the canvas behaviours of FR-2 (AC-2.1–2.3): an open board renders tldraw's infinite,
pannable, zoomable canvas with the default toolbar; create/move/resize/delete update immediately;
Undo/Redo work via the keyboard shortcuts. It is the first task of Phase 2 and the first time
`<BoardCanvas>` and a live `<Tldraw>` exist in the app.

The phase boundary matters. The end-state board page (ARCHITECTURE §3.1/§5.1) wires
`useSync({ uri })` → `<Tldraw store={syncStore}>` against the persistent sync server — but that server
(**T2.2**), its Postgres persistence adapter (**T2.3**), and the single-client end-to-end wiring
(**T2.4**) do not exist yet. T2.1 must make AC-2.1–2.3 provable *now*, without inventing the sync
process, and without violating CONVENTIONS §7 ("the sync server is the only writer of canvas state").

## Decision

### 1. Local-first via tldraw's `persistenceKey` — no `useSync` in T2.1
`<BoardCanvas boardId>` renders `<Tldraw persistenceKey={boardId} />` and nothing else store-related.
`persistenceKey` is tldraw's own per-document **local IndexedDB** store (verified against the
installed `tldraw@5.1` types: `persistenceKey?: string` on `TldrawEditorBaseProps`). This gives a
fully working single-player canvas — all of AC-2.1–2.3 — with zero backend.

Crucially this does **not** breach "sync server is the only writer of canvas state": the local
IndexedDB store is per-browser scratch state, not the durable Postgres snapshot. T2.4 swaps the local
store for the `useSync` store (the WebSocket store backed by the sync server), at which point the sync
server becomes the authoritative writer per ARCHITECTURE §1/§5. Keying local persistence by the board
id means a single-browser reload already restores in-progress work, and the key lines up with the
room id the synced store will use.

### 2. Identity pushed via `setUserPreferences` in a post-mount effect
This browser's `LocalIdentity` (`lib/identity.ts`, ADR-0005) is a verified structural subset of
tldraw's `TLUserPreferences` (`id` required; `name`/`color` optional), so it maps on with **no
reshaping** — exactly the integration seam T1.4 documented. We call `setUserPreferences({ id, name,
color })` from a `useEffect` (post-mount), never during render: identity is read from `localStorage`,
which is absent during SSR, so reading it at render time would risk a hydration mismatch. This wires
the AC-6.1 identity into tldraw now; the cross-context cursor/presence *proof* is Phase 4 (AC-4.1).
Identity is applied without storing it in React state, so `<Tldraw>` still mounts exactly once (a
state set would re-render and re-instantiate tldraw's store).

### 3. Sizing: an `absolute inset-0` canvas cell, not a percentage height
tldraw measures its parent and its `.tl-container` fills it; given a zero-height parent it collapses
and the canvas is hidden. A naïve `h-full` (`height: 100%`) wrapper resolves to **0** here because
the board page's flex cell has a flex-derived height, not an explicitly set length, so percentage
height has nothing definite to resolve against (observed live: wrapper/container/canvas all 0px while
the flex cell was 667px). The fix: the board page gives the canvas a `relative min-h-0 flex-1` cell
(a real box in the full-viewport flex column under the compact board-name header), and `<BoardCanvas>`
pins its wrapper `absolute inset-0` to fill that positioned cell. tldraw then renders into a concrete
box. The body stays `min-h-full` (untouched) so the text-heavy `/boards` and not-found pages are
unaffected.

### 4. E2E drives the public `Editor`, asserts via verified 5.1 selectors
tldraw renders a real DOM/canvas editor that happy-dom cannot mount, so AC-2.1–2.3 are a Playwright
gate (`e2e/board-canvas.spec.ts`); Vitest covers only the wiring (below). To assert shape state
deterministically — and avoid brittle pointer-coordinate drawing whose pixel math drifts between
versions — `<BoardCanvas>` exposes the live `Editor` on a typed `window.__boardEditor` (via tldraw's
`onMount`; no `any`). The spec creates/moves/resizes/deletes through the public editor API and reads
`getCurrentPageShapeIds().size` back. Selectors were verified against the *installed* tldraw 5.1
markup, not memory: the canvas is `.tl-canvas`; the default toolbar is the accessible
`getByRole("toolbar", { name: "Tools" })` (the bare `.tlui-toolbar` class matches 7 option rows —
Color/Fill/Size/… — and is ambiguous), with per-tool `data-testid="tools.select"` /
`"tools.draw"`. AC-2.3 dispatches the **real** `⌘/Ctrl+Z` and `⇧⌘/⇧Ctrl+Z` key events against the
focused canvas (clicking its centre, since corners are covered by floating UI), exercising the actual
shortcut path; the platform "mod" key is `Meta` on macOS, `Control` elsewhere.

## Consequences

- **Testing split (CONVENTIONS §5):** the always-on `verify` lane gets a Vitest component test
  (`tests/board/board-canvas.test.tsx`) that **mocks** the `tldraw` module (and stubs the
  `tldraw/tldraw.css` import, which happy-dom can't load) and asserts only the wiring this component
  owns — `<Tldraw>` renders exactly once, `persistenceKey === boardId`, and the local identity reaches
  `setUserPreferences`. The live canvas behaviour (AC-2.1–2.3) is the Playwright gate.
- **Regression surface:** the board page swapped its placeholder body for a header + canvas layout but
  kept the T1.5 `notFound()` existence guard, the §5.1 `touchBoardOpened` open-flow write,
  `<RegisterKnownBoard>`, and the board-name `<h1>`. The full e2e suite (12 specs) stays green,
  including the Phase 1 boards-CRUD and 404 flows that depend on that heading and route.
- **Clean seam for T2.4:** swapping `persistenceKey` for a `useSync`-backed `store` is a localized
  change inside `<BoardCanvas>`; the page, sizing, identity wiring, and the editor-exposing `onMount`
  hook all carry over. `NEXT_PUBLIC_SYNC_URL` is already in the env contract for when that lands.
- **Known limitation (intentional):** until T2.4, edits persist only to the local browser's IndexedDB
  — not to Postgres and not across browsers. That is the defined scope of T2.1; AC-5.* persistence and
  multiplayer are explicitly later tasks.
