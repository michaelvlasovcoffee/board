# ADR-0010 — Persistence adapter: jsonb snapshots, debounced save, async cold-load on room init

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T2.3)

## Context

T2.3 makes canvas state durable. ARCHITECTURE §3.2/§5.1 and ADR-0007 specify: the sync server is the
**only** writer of canvas state (CONVENTIONS §7); a tldraw `RoomSnapshot` is plain JSON stored in the
`board_snapshots.snapshot` **jsonb** column (ADR-0001), one row per board; persistence is **debounced**
(~1–2 s after the last change, AC-5.1) and a snapshot must be **loadable on room init** to restore the
last persisted state (AC-5.3). T2.2 left an explicit seam: the default room factory built an *empty*
`InMemorySyncStorage` with `// T2.3` markers where the load + debounced save belong.

The friction: room creation in T2.2 was **synchronous** (`getOrCreateRoom(boardId): RoomHandle`), but
loading a snapshot from Postgres is **async**. The seam had to become async without breaking the room
registry's lazy-create / cache / ref-count / evict contract or its unit tests.

## Decision

### 1. Three small, db-injectable pieces in `server/persistence.ts`
- `loadSnapshot(db, boardId): Promise<RoomSnapshot | null>` — selects the one jsonb cell; `null` for a
  never-persisted board (→ a fresh empty room). The stored value is opaque JSON we wrote, returned as
  `RoomSnapshot` for the factory to seed storage.
- `saveSnapshot(db, boardId, snapshot): Promise<void>` — an **idempotent UPSERT** by the `board_id`
  primary key (`insert … onConflictDoUpdate({ target: board_id, set: { snapshot, updatedAt: now() } })`).
  One row per board, latest wins; a re-save never duplicates or errors (AC-5.1 durability;
  ADR-0007 "keep snapshot writes idempotent").
- `createSnapshotPersister({ save }): SnapshotPersister` — a **debounce scheduler** decoupled from the
  DB. `scheduleSave()` (re-)arms a single timer; only the last change in a burst results in a write,
  `SNAPSHOT_DEBOUNCE_MS = 1500` (≤ 2 s, AC-5.1) after it. `flush()` runs any *pending* save immediately
  and cancels the timer; a no-op when nothing is pending. The `save` closure is injected by the factory
  (`() => saveSnapshot(db, boardId, room.getCurrentSnapshot())`), so the scheduler itself is pure and
  fully unit-testable with fake timers — no DB, no wall-clock sleeps.

Why a separate scheduler rather than debouncing inside `saveSnapshot`: the debounce is **per room**
(one in-flight timer per board) and must be flushable on eviction; making it a small object the factory
owns keeps `saveSnapshot` a stateless query and the timing logic independently testable.

### 2. The default room factory is now async and wires the full lifecycle
The wiring lives in an exported, **db-injectable** `createPersistentRoom(database, boardId, onSessionRemoved)`;
`defaultCreateRoom` is just that bound to the shared Drizzle client. Extracting it makes the AC-5.1/5.3
*integration* (real `TLSocketRoom` onChange → debounced save → Postgres; non-empty cold-load) drivable in
a DB-gated test without a WebSocket. It `loadSnapshot`s, seeds `new InMemorySyncStorage({ snapshot })`
(load-on-room-init, AC-5.3), and sets `onChange: () => persister.scheduleSave()` (DOCUMENT changes only —
presence is ephemeral and never persisted, CONVENTIONS §7). We keep the non-deprecated
`storage`/`InMemorySyncStorage` path (ADR-0007), now *with* a snapshot instead of without one.

The final persist is a real **durability barrier**, not fire-and-forget. The room exposes
`dispose(): Promise<void>` = `await persister.flush()` then `close()`. `onSessionRemoved` no longer flushes
itself; it only reports to the registry, which calls `dispose()` and **awaits it** before releasing the
room (see §3) — so even on SIGTERM/crash the eviction path has a single awaited write to wait on (AC-5.2).

### 2a. `flush()` tracks the in-flight save (no false "done")
The original `flush()` returned a no-op whenever `pending === false`, but a debounced timer that had
already *fired* could still have a `save()` in flight — so a caller awaiting `flush()` could not know the
final write had committed. `createSnapshotPersister` now tracks the **in-flight** save promise: `flush()`
drains in a loop — await any running write, then run+await a change that was scheduled *while* that write
ran — so when it resolves the durable state reflects the last scheduled change (closes the AC-5.2
trailing-edit window). Covered by two new fake-timer unit tests (await-in-flight; drain-mid-write change).

### 3. `RoomRegistry` caches the in-flight creation **Promise**, not the resolved room
`getOrCreateRoom(boardId)` returns `Promise<RoomHandle>` and the registry map is
`Map<string, Promise<RoomHandle>>`. Caching the *Promise* (not the awaited room) means two near-simultaneous
connects for the same board **share one room and one snapshot load** — the second connect awaits the
first's creation rather than racing a duplicate room (and a duplicate jsonb read). If creation rejects
(e.g. a failed load), the entry is un-cached so the next connect retries instead of being stuck with a
poisoned Promise. `size()`/`isWarm()` are unchanged (map membership).

### 3a. Eviction is **awaited** and gated against a read-after-write race
`evict(boardId)` now returns `Promise<void>` and is the durable path: it drops the `rooms` entry
synchronously (so `isWarm` flips immediately) but records the in-flight eviction in a separate
`Map<string, Promise<void>>` (`evicting`) that resolves only **after** `dispose()`'s final write commits and
the room closes. Crucially, `getOrCreateRoom` **chains room creation after any pending eviction for the
same id** — so a reconnect that lands inside the departing session's final-save window cold-loads the
*just-saved* snapshot, not the stale prior row. Without this, the old fire-and-forget flush + synchronous
delete let a reconnect cold-load the OLD row and then overwrite the trailing edits (the major review
finding). A deterministic unit test (a held-open `dispose()`) pins the ordering: `create#1 → dispose#1
commit → create#2`.

### 4. The entrypoint awaits room creation before attaching the socket
`server/sync-server.ts` `await`s `getOrCreateRoom(boardId)` then `handleSocketConnect`; on a creation
failure it closes the socket cleanly (logged) rather than leaking it. The upgrade decision (only a
well-formed `/connect/:id`, T2.2) and `/healthz` are untouched.

## Consequences

- **Testing split (CONVENTIONS §5).** The always-on `verify` lane gets `tests/server/persistence.test.ts`:
  `loadSnapshot`/`saveSnapshot` Drizzle wiring against a **mocked** db (asserting the UPSERT target/set), and
  the debounce + flush contract via **fake timers** (burst → one save; flush persists & cancels;
  flush-with-nothing-pending is a no-op; flush **awaits an in-flight save**; flush **drains a mid-write
  change**). The registry's read-after-write ordering is pinned by a deterministic unit test (held-open
  `dispose()`), and `dispose()` is asserted to be preferred over `close()`.
- **The AC-5.1/5.3 *integration* now has real coverage.** `tests/server/rooms.int.test.ts` (DATABASE_URL-gated)
  drives `createPersistentRoom` with a **real `TLSocketRoom`**: an `updateStore` edit lands as a real
  `board_snapshots` row within the 2 s budget (AC-5.1); `dispose()` flushes a within-window final edit to
  Postgres (AC-5.2); and a room opened for a board with a **non-empty** persisted snapshot comes up
  **containing** that shape (AC-5.3 — not just the trivial null case). The isolated jsonb round-trip stays
  in `persistence.int.test.ts` (exact snapshot incl. nested/unicode props, UPSERT one-row + `updated_at`
  advance, FK cascade).
- **A real room now needs a DB.** The T2.2 unit case that built a *real* `TLSocketRoom` in the
  connection-less lane moved behind `describe.skipIf(!DATABASE_URL)` — the default factory legitimately
  cold-loads from Postgres now. For a fresh (never-persisted) id, `loadSnapshot` returns `null`, so the
  case still asserts "no shapes loaded"; it just does so over the real load path.
- **The DB-backed proofs run in an automated gate (not just locally).** `npm run verify:db` runs the same
  suite *with* `DATABASE_URL` set, and `.github/workflows/ci.yml` adds a `verify-db` job that boots a
  Postgres service, applies migrations, and runs it — so the load-bearing AC-5.1/5.2/5.3 DB behavior is
  actually executed in CI (the fast connection-less `verify` lane still runs unchanged). This answers
  CLAUDE.md "if you can't verify it, don't ship it": the gated tests are no longer *only* skipped.
- **`verify` green** (149 Vitest pass / 22 DB-gated-skip; **171 pass with `DATABASE_URL`**, 0 skipped).
  **`test:e2e` 17 pass** — `e2e/sync-server.spec.ts` (connect / stay-open / live `onSessionRemoved`→evict
  over the new awaited-dispose path / reject malformed) is green; those specs use fresh ids and make no
  edits, so no save fires and no FK is touched.
- **Scope boundary.** T2.3 proves the adapter + load-on-init + debounced-save-on-change at the unit/
  integration level. The end-to-end single-client truth — edit in the live `<Tldraw>` → reload → restored,
  and the cross-restart durability (AC-5.4) — is **T2.4** (`useSync` ↔ sync server) and the
  `e2e/persistence.spec.ts` strategy already recorded in ADR-0007.
- **Reversibility.** The debounce window is a single exported constant; switching storage backends
  (e.g. `SQLiteSyncStorage`) or tuning the debounce touches only this adapter + the factory seam.
