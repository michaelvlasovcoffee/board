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
import { snapshotByteLength, snapshotWithinBounds } from "@/server/security";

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
  // T5.1 (NFR-4): refuse to persist an over-bound snapshot rather than landing a pathological/oversized
  // payload in Postgres. The bound here is the FULL-DOCUMENT cap (MAX_SNAPSHOT_BYTES, server/security.ts)
  // — DISTINCT from and far above the per-frame MAX_WS_MESSAGE_BYTES — because BoardCanvas embeds images
  // inline (base64) in the document, so a legitimate board with several pasted images can total many MiB
  // and must still persist (else the save throws, the persister swallows it, and every later edit is lost
  // on eviction). An oversized save throws (caught by the persister's onError, which logs and never
  // crashes the long-lived process); the bound is a backstop against a pathological snapshot only.
  if (!snapshotWithinBounds(snapshot)) {
    throw new Error(
      `saveSnapshot: snapshot for board=${boardId} exceeds the max size (${snapshotByteLength(snapshot)} bytes)`,
    );
  }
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
   * Settle the persister: cancel the debounce, await any save already in flight, then perform ONE
   * final save of the current state. When the returned promise resolves, the latest committed state
   * is durably persisted. Used on room eviction so the final state is always written before the room
   * is released (AC-5.2).
   *
   * The final save is UNCONDITIONAL — it does NOT depend on a prior `scheduleSave()` having run.
   * This is the durability barrier: tldraw delivers the storage `onChange` (which calls
   * `scheduleSave()`) via a MicrotaskNotifier — i.e. on a LATER microtask, not synchronously with the
   * edit (@tldraw/sync-core MicrotaskNotifier). If eviction's `flush()` runs in the same macrotask as
   * the edit, before that microtask drains, a flush that only saved "if something was scheduled"
   * would see nothing scheduled and silently drop the final edit. By always reading the live snapshot
   * via the injected `save` here, durability is enforced by the code, not by incidental event-loop
   * ordering.
   */
  flush(): Promise<void>;
}

/**
 * Build a debounced persister around a `save` function (which captures the board + how to read the
 * current snapshot — e.g. `() => saveSnapshot(db, boardId, room.getCurrentSnapshot())`).
 *
 * - `scheduleSave()` (wire to the storage `onChange`) (re-)arms a timer; only the last change in a
 *   burst results in a write, ~`SNAPSHOT_DEBOUNCE_MS` after it (AC-5.1).
 * - `flush()` clears the timer, awaits any in-flight save, then performs ONE final save of the
 *   current state — UNCONDITIONALLY, so it never depends on the microtask-deferred `onChange` having
 *   already armed `scheduleSave()` (AC-5.2). A caller awaiting `flush()` knows the latest committed
 *   state is durably persisted; the room is closed straight after, so the final save captures the
 *   true last edit even when eviction races tldraw's async change delivery.
 */
export function createSnapshotPersister(opts: {
  save: () => Promise<void>;
  /**
   * Optional sink for a COMPLETED save (T5.3, NFR-6: the persist-success half of observability). The
   * persister calls this once each time `save()` resolves — the server wires it to a structured
   * `snapshot_saved` log so a successful persist is observable, not just failures. Defaults to a
   * no-op. Like `onError`, it must never alter control flow: it is called AFTER the write settles and
   * is wrapped so a throwing hook can never escape into the fire-and-forget debounce timer / flush.
   */
  onSuccess?: () => void;
  /**
   * Optional sink for a failed save. The sync server is a long-lived process shared by every board's
   * room, so a transient write failure (e.g. a board deleted mid-session → FK violation) must NEVER
   * crash it: the persister swallows the rejection internally and reports it here instead. Defaults
   * to a no-op; the server wires it to structured logging.
   */
  onError?: (err: unknown) => void;
}): SnapshotPersister {
  const { save, onSuccess, onError } = opts;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The save that is currently executing (timer fired or flush invoked it), tracked so flush() can
  // await an already-running write before issuing its final one. Undefined when idle.
  //
  // We deliberately DON'T track a `pending` boolean to gate flush: tldraw delivers the storage
  // onChange (-> scheduleSave) via a MicrotaskNotifier (a LATER microtask, not synchronous with the
  // edit), so on a same-macrotask eviction such a flag can still be false even though the document
  // just changed. flush() therefore always reads the live snapshot rather than trusting a flag.
  let inFlight: Promise<void> | undefined;

  function clear(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  // Run `save()` while tracking it as the in-flight write, clearing the tracker once it settles. On a
  // successful write, fire the optional onSuccess hook (the NFR-6 persist-success signal). The hook is
  // wrapped so a throw from it can never escape into the fire-and-forget timer/flush; it runs AFTER the
  // write so it never delays the save itself. A rejected save propagates (the caller's .catch routes it
  // to onError) and does NOT fire onSuccess.
  function runSave(): Promise<void> {
    const running = Promise.resolve()
      .then(save)
      .then(() => {
        if (onSuccess) {
          try {
            onSuccess();
          } catch {
            // A logging hook must never crash the long-lived sync process or break the save's promise.
          }
        }
      })
      .finally(() => {
        // Only clear the tracker if it still points at THIS run (a later run may have replaced it).
        if (inFlight === running) inFlight = undefined;
      });
    inFlight = running;
    return running;
  }

  return {
    scheduleSave(): void {
      clear();
      timer = setTimeout(() => {
        timer = undefined;
        // The debounce-timer path is fire-and-forget, so a rejected write would otherwise surface as
        // an UNHANDLED rejection and crash the long-lived sync process. Swallow it here and surface
        // via `onError` (flush() has its own .catch for the eviction path). The next change re-arms a
        // fresh save, so a transient failure self-heals.
        runSave().catch((err) => onError?.(err));
      }, SNAPSHOT_DEBOUNCE_MS);
    },
    async flush(): Promise<void> {
      // Cancel the debounce timer: we persist NOW rather than waiting out the window.
      clear();
      // Drain any write already running (a debounced timer that fired but hasn't committed), so the
      // final save below observes a settled writer. Swallow its failure here — a transient DB error
      // must not reject the eviction path; the injected `save` owns its own logging.
      if (inFlight) await inFlight.catch(() => {});
      // A fresh change may have re-armed the debounce timer while we awaited the in-flight write;
      // cancel it too, since the unconditional final save below subsumes it.
      clear();
      // The durability barrier: ALWAYS perform one final save of the current state. Because tldraw's
      // onChange is microtask-deferred (see above), a same-macrotask eviction may not have armed any
      // save yet; reading the live snapshot via `save` here makes the AC-5.2 promise — "the final
      // state commits before release" — airtight against tldraw's async change delivery, not reliant
      // on event-loop ordering.
      //
      // This is the MOST CONSEQUENTIAL persist in the system — the last-user-leave / room-eviction
      // write that commits the departing session's final edits. If it fails (e.g. the board was
      // deleted mid-session → FK violation on the snapshot UPSERT) the user's last edits are lost, and
      // NFR-6 (T5.3) requires that failure to be OBSERVABLE. So route the rejection through `onError`
      // (a structured `snapshot_save_failed` log) — symmetric with the debounce-timer path and with
      // the success half (`onSuccess` already fires on this flush path). The rejection is still
      // SWALLOWED after logging: a transient DB error must never reject the eviction path (T5.2), and
      // `onError` is a side-effect-only logging hook that never alters control flow.
      await runSave().catch((err) => onError?.(err));
      // Final cancel: a scheduleSave() that arrived DURING the await above would have armed a fresh
      // debounce timer that nothing else clears — and the caller (room dispose) closes the room right
      // after flush() resolves, so that stray timer would later fire a save against a CLOSED room. The
      // real last-leave path never arms it (no edits arrive once the last session is gone), but clearing
      // here makes flush() leave the persister quiescent regardless of who calls it.
      clear();
    },
  };
}
