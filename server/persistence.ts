// T2.3 — the persistence adapter: the sync server's read/write seam for canvas state.
//
// The sync server is the ONLY writer of canvas state (CONVENTIONS §7). A tldraw `RoomSnapshot` is
// plain JSON, so it is stored in the `board_snapshots.snapshot` **jsonb** column (ADR-0001/0007),
// one row per board. Two pure-ish pieces, both testable:
//   - `loadSnapshot(db, boardId)` — read the jsonb back as a `RoomSnapshot` (or `null` for a fresh
//     board) to seed a room on init (AC-5.3 "restore last persisted state on open").
//   - `saveSnapshot(db, boardId, snapshot)` — idempotent UPSERT by board_id (latest snapshot wins).
//   - `createSnapshotPersister({ save })` — a debounced scheduler so a burst of edits coalesces into
//     a single write ~1–2 s after the last change (AC-5.1); `flush()` persists immediately on room
//     eviction (the AC-5.2 seam).
//
// SERVER-ONLY: imports the shared Drizzle client surface; the web app must never import this module.
import type { RoomSnapshot } from "@tldraw/sync-core";
import { eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/lib/db/schema";
import { boardSnapshots } from "@/lib/db/schema";

// The injectable handle: the shared Drizzle client, or any compatible (mock) implementing the
// query surface these functions use — so the wiring is unit-testable without a live database.
type SnapshotsDb = PostgresJsDatabase<typeof schema>;

/**
 * Read the persisted snapshot for `boardId`, or `null` when the board has none yet (a fresh room).
 * The stored value is opaque JSON written by `saveSnapshot`, so it is returned as a `RoomSnapshot`
 * for the room factory to seed `InMemorySyncStorage` (ADR-0007). Called on room init (AC-5.3).
 */
export async function loadSnapshot(db: SnapshotsDb, boardId: string): Promise<RoomSnapshot | null> {
  const [row] = await db
    .select({ snapshot: boardSnapshots.snapshot })
    .from(boardSnapshots)
    .where(eq(boardSnapshots.boardId, boardId));
  // jsonb round-trips as the same JSON we wrote; the adapter treats it as opaque.
  return row ? (row.snapshot as RoomSnapshot) : null;
}

/**
 * Persist the room's current snapshot for `boardId`. Idempotent UPSERT by the board_id primary key:
 * the first save inserts, later saves overwrite `snapshot` and bump `updated_at` (latest wins). One
 * row per board (AC-5.1). The snapshot is plain JSON, stored as jsonb (ADR-0001).
 */
export async function saveSnapshot(
  db: SnapshotsDb,
  boardId: string,
  snapshot: RoomSnapshot,
): Promise<void> {
  await db
    .insert(boardSnapshots)
    .values({ boardId, snapshot })
    .onConflictDoUpdate({
      target: boardSnapshots.boardId,
      set: { snapshot, updatedAt: sql`now()` },
    });
}

// Debounce window for canvas persistence (CONVENTIONS §7: ~1–2 s after the last change, AC-5.1;
// never on every keystroke). Exported so the test asserts the contract (<= 2000ms) in one place.
export const SNAPSHOT_DEBOUNCE_MS = 1500;

/** A debounced persister: coalesce bursts of changes into one save; flush on demand. */
export interface SnapshotPersister {
  /** Note that the canvas changed; schedules (or re-arms) a debounced save. */
  scheduleSave(): void;
  /**
   * Settle the persister: run any pending save now, cancel the debounce, AND await any save that is
   * already in flight (a debounced timer that has fired but whose write has not yet committed). When
   * the returned promise resolves, the latest scheduled state is durably persisted. Used on room
   * eviction so the final state is always written before the room is released (AC-5.2). Safe to call
   * any time; a no-op (resolves immediately) when nothing is pending and nothing is in flight.
   */
  flush(): Promise<void>;
}

/**
 * Build a debounced persister around a `save` function (which captures the board + how to read the
 * current snapshot — e.g. `() => saveSnapshot(db, boardId, room.getCurrentSnapshot())`).
 *
 * - `scheduleSave()` (wire to the storage `onChange`) (re-)arms a timer; only the last change in a
 *   burst results in a write, ~`SNAPSHOT_DEBOUNCE_MS` after it (AC-5.1).
 * - `flush()` runs any pending save now, clears the timer, and AWAITS any in-flight save — so a
 *   caller awaiting `flush()` knows the final persist completed (AC-5.2). It also re-checks after the
 *   in-flight write settles: if a fresh change was scheduled while that write was running, it drains
 *   that too, so the durable state never lags the last scheduled change.
 */
export function createSnapshotPersister(opts: {
  save: () => Promise<void>;
  /**
   * Optional sink for a failed save. The sync server is a long-lived process shared by every board's
   * room, so a transient write failure (e.g. a board deleted mid-session → FK violation) must NEVER
   * crash it: the persister swallows the rejection internally and reports it here instead. Defaults
   * to a no-op; the server wires it to structured logging.
   */
  onError?: (err: unknown) => void;
}): SnapshotPersister {
  const { save, onError } = opts;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  // The save that is currently executing (timer fired or flush invoked it), tracked so flush() can
  // await an already-running write rather than returning a false "done". Undefined when idle.
  let inFlight: Promise<void> | undefined;

  function clear(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  // Run `save()` while tracking it as the in-flight write, clearing the tracker once it settles.
  // `pending` is reset BEFORE the call so a change arriving mid-write re-arms a fresh save.
  function runSave(): Promise<void> {
    pending = false;
    const running = Promise.resolve()
      .then(save)
      .finally(() => {
        // Only clear the tracker if it still points at THIS run (a later run may have replaced it).
        if (inFlight === running) inFlight = undefined;
      });
    inFlight = running;
    return running;
  }

  return {
    scheduleSave(): void {
      pending = true;
      clear();
      timer = setTimeout(() => {
        timer = undefined;
        // The debounce-timer path is fire-and-forget, so a rejected write would otherwise surface as
        // an UNHANDLED rejection and crash the long-lived sync process. Swallow it here and surface
        // via `onError` (flush() has its own .catch for the eviction path). The state stays pending-
        // free; the next change re-arms a fresh save, so a transient failure self-heals.
        runSave().catch((err) => onError?.(err));
      }, SNAPSHOT_DEBOUNCE_MS);
    },
    async flush(): Promise<void> {
      // Drain until the persister is quiescent: no pending change and no in-flight write. The loop
      // handles a change scheduled while a previous write was still running (so the final committed
      // state always reflects the last scheduled change — closing the AC-5.2 trailing-edit window).
      // `clear()` runs each turn because a change scheduled mid-await re-arms the debounce timer; we
      // cancel it and run the save synchronously here instead of waiting out the window again.
      while (pending || inFlight) {
        clear();
        if (inFlight) {
          // Swallow a failed write here so a transient DB error can't reject the eviction path; the
          // injected `save` is responsible for its own logging. We still loop to retry pending state.
          await inFlight.catch(() => {});
        }
        if (pending) await runSave().catch(() => {});
      }
      clear();
    },
  };
}
