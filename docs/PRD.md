# Board — Product Requirements (PRD)

> **Status:** source of truth for the MVP. This is the *requirements* artifact of our
> spec-driven workflow (see `docs/ROADMAP.md` for the build plan and
> `docs/ARCHITECTURE.md` for the technical design).
>
> Acceptance criteria use **EARS** notation — `WHEN <trigger> THE SYSTEM SHALL <response>` —
> so each one maps directly to an automated test. Every `AC-*` must be covered by a
> Vitest unit test or a Playwright E2E test before its feature is "done".

---

## 1. Vision

**Board** is a collaborative, real-time whiteboard (Miro-like): an infinite canvas where
multiple people draw shapes, write sticky notes, and see each other's cursors live. The MVP
proves the hard part — **low-latency, conflict-free multiplayer with durable persistence** —
on a Next.js + TypeScript + PostgreSQL stack, with the canvas itself provided by the
**tldraw** SDK.

**Goal of the MVP:** two or more people open the same board link and collaborate in
real time; their work survives a full restart of every process.

## 2. Personas

| Persona | Need |
| --- | --- |
| **Facilitator** | Spin up a board fast, share a link, run a session. |
| **Collaborator** | Join via link, draw/annotate, see who else is editing. |
| **Returning user** | Reopen a board later and find it exactly as left. |

## 3. Scope

**In scope (MVP):** board lifecycle (create/list/open/rename/delete), tldraw canvas editing,
real-time multiplayer sync, live cursors + presence, persistence to Postgres, lightweight
anonymous identity, link-based sharing.

**Out of scope (MVP):** see §7.

## 4. Functional requirements

### FR-1 — Board lifecycle
*As a facilitator, I can create and manage boards.*

- **AC-1.1** — WHEN a user clicks **New board** THE SYSTEM SHALL create a board with a
  unique, unguessable id and navigate to `/board/{id}`.
- **AC-1.2** — WHEN a user opens `/boards` THE SYSTEM SHALL list that user's known boards
  (most-recently-opened first) with name and last-opened time.
- **AC-1.3** — WHEN a user renames a board THE SYSTEM SHALL persist the new name and reflect
  it in the board list and the board header.
- **AC-1.4** — WHEN a user deletes a board THE SYSTEM SHALL remove the board and its persisted
  canvas state, and any subsequent visit to `/board/{id}` SHALL return a 404 view.
- **AC-1.5** — WHEN a user opens `/board/{id}` for a non-existent id THE SYSTEM SHALL render a
  "board not found" view (HTTP 404), not crash.

### FR-2 — Canvas editing
*As a collaborator, I can edit an infinite canvas.* (tldraw provides the canvas; these are the
behaviors we depend on and must keep working.)

- **AC-2.1** — WHEN a board is open THE SYSTEM SHALL render an infinite, pannable, zoomable
  tldraw canvas with the default toolbar (select, draw, shapes, arrow, text, sticky note, eraser).
- **AC-2.2** — WHEN a user creates, moves, resizes, or deletes a shape THE SYSTEM SHALL update
  the canvas immediately (optimistic, local-first).
- **AC-2.3** — WHEN a user presses Undo/Redo (or ⌘/Ctrl+Z / ⇧⌘/Ctrl+Z) THE SYSTEM SHALL undo/redo
  that user's own most recent canvas operations.

### FR-3 — Real-time multiplayer sync
*As a collaborator, my changes appear for everyone on the board.*

- **AC-3.1** — WHEN user A creates or modifies a shape on a board AND user B has the same board
  open THE SYSTEM SHALL render the change in user B's canvas within **200 ms** (local network).
- **AC-3.2** — WHEN two users edit concurrently THE SYSTEM SHALL converge to a single consistent
  state for all clients with no lost updates and no manual conflict resolution.
- **AC-3.3** — WHEN a user's WebSocket connection drops THE SYSTEM SHALL automatically reconnect
  and reconcile state without losing the user's un-acknowledged local changes.
- **AC-3.4** — WHILE a client is disconnected THE SYSTEM SHALL surface a visible "reconnecting"
  status and SHALL clear it on successful resync.

### FR-4 — Presence & live cursors
*As a collaborator, I can see who else is here and where they are.*

- **AC-4.1** — WHEN a user moves their pointer over a board THE SYSTEM SHALL broadcast a live
  cursor (position + display name + color) to all other users on that board.
- **AC-4.2** — WHEN a user joins or leaves a board THE SYSTEM SHALL update the presence list of
  active collaborators for everyone on the board within 1 s.
- **AC-4.3** — WHEN a user has a selection THE SYSTEM MAY show that selection's bounds to peers
  (nice-to-have; not blocking).

### FR-5 — Persistence
*As a returning user, my board is exactly as I left it.*

- **AC-5.1** — WHEN the canvas of a board changes THE SYSTEM SHALL persist the board's state to
  PostgreSQL within **2 s** of the last change (debounced).
- **AC-5.2** — WHEN the last collaborator leaves a board THE SYSTEM SHALL persist the final
  state before releasing the room.
- **AC-5.3** — WHEN a user opens a board THE SYSTEM SHALL restore the last persisted state.
- **AC-5.4** — WHEN every process (web app, sync server) is restarted AND a user reopens a board
  THE SYSTEM SHALL restore the last persisted state (no data loss across restarts).

### FR-6 — Identity & sharing
*As a facilitator, I can share a board by link; collaborators have a recognizable identity.*

- **AC-6.1** — WHEN a user first uses the app THE SYSTEM SHALL assign a display name and color
  (editable), persisted locally, used for their cursor and presence.
- **AC-6.2** — WHEN a user copies a board's share link THE SYSTEM SHALL produce a URL whose
  unguessable id is the only credential needed to join (MVP capability-URL share model).
- **AC-6.3** — WHEN any user opens a valid board link THE SYSTEM SHALL admit them as a
  collaborator (no account required for the MVP).

## 5. Non-functional requirements

- **NFR-1 Latency** — remote canvas change visible to peers in < 200 ms p50 on local network;
  cursor updates throttled/batched (target ≤ 60 Hz, coalesced).
- **NFR-2 Concurrency** — a single board supports ≥ 10 concurrent collaborators in the MVP.
- **NFR-3 Reliability** — automatic client reconnect; no canvas data loss on reconnect or on a
  single-process restart; persistence is the durable source of truth.
- **NFR-4 Security** — board ids are unguessable (≥ 21-char nanoid); the sync server validates
  room ids and bounds message/snapshot size; no secrets reach the client; API routes are
  CSRF-safe.
- **NFR-5 Browser support** — current desktop Chrome, Edge, Firefox, Safari.
- **NFR-6 Observability** — the sync server emits structured logs (connect/disconnect, persist
  success/failure, errors) and exposes a `/healthz` endpoint.
- **NFR-7 Accessibility** — keyboard navigation for app chrome (board list, header, dialogs);
  inherit tldraw's canvas a11y baseline.

## 6. Definition of MVP "done"

The MVP is done when **all `AC-*` are covered by passing automated tests** and:

1. `npm run verify` is green (typecheck + lint + unit tests).
2. The Playwright **two-context multiplayer** suite passes: two simulated users on one board
   see each other's shapes and cursors, and converge under concurrent edits (AC-3.1, AC-3.2, AC-4.1).
3. A persistence E2E passes: edit → restart processes → reopen → state restored (AC-5.4).
4. A human can run `docker compose up -d db && npm run dev`, open two browser windows on the
   same board link, and collaborate live.

## 7. Out of scope (explicitly deferred)

Accounts / passwords / OAuth · organizations & teams · granular roles/permissions ·
comments & chat · exports (PNG/PDF/SVG) · templates · image/file uploads · version history /
time travel · offline editing · mobile-optimized UI · full-text search · audit logs.

> Deferring these is deliberate — they are documented here so the agent does **not** build them
> in the MVP. Revisit post-MVP via new PRD entries.

## 8. Glossary

- **Board** — one whiteboard document; its id is also its realtime *room* id.
- **Room** — a live sync session for one board, hosted as a single persistent server object.
- **Snapshot** — the serialized canvas state persisted to Postgres.
- **Presence** — ephemeral per-user state (cursor, name, color, selection) — not persisted.
