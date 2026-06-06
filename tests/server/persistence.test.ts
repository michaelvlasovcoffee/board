import type { RoomSnapshot } from "@tldraw/sync-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSnapshotPersister,
  loadSnapshot,
  SNAPSHOT_DEBOUNCE_MS,
  saveSnapshot,
} from "@/server/persistence";

// T2.3 — persistence adapter. The unit lane (always in `npm run verify`) covers exactly the
// pieces that DON'T need a live database:
//   1. `loadSnapshot` / `saveSnapshot` Drizzle wiring, asserted against a MOCKED db handle (the
//      live jsonb round-trip is in persistence.int.test.ts, DATABASE_URL-gated).
//   2. The debounce scheduler (AC-5.1): rapid changes coalesce into a single save ~1–2 s after the
//      last change, proven with fake timers (no wall-clock sleeps).
// SERVER-ONLY: this module is the sync server's writer of canvas state (CONVENTIONS §7).

const BOARD_ID = "abcdefghijklmnopqrstu"; // 21-char nanoid shape

// A minimal RoomSnapshot — only `documents`/`clock` are required by the type; the adapter treats
// it as opaque JSON, so the exact contents don't matter to these tests.
function sampleSnapshot(clock = 1): RoomSnapshot {
  return { clock, documents: [] };
}

describe("loadSnapshot", () => {
  it("returns the stored snapshot for a board that has one", async () => {
    const snapshot = sampleSnapshot(7);
    const where = vi.fn().mockResolvedValue([{ snapshot }]);
    const from = vi.fn().mockReturnValue({ where });
    const select = vi.fn().mockReturnValue({ from });
    const db = { select } as unknown as Parameters<typeof loadSnapshot>[0];

    const result = await loadSnapshot(db, BOARD_ID);

    expect(result).toEqual(snapshot);
    expect(select).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledTimes(1);
    expect(where).toHaveBeenCalledTimes(1);
  });

  it("returns null when no snapshot row exists (fresh board)", async () => {
    const where = vi.fn().mockResolvedValue([]);
    const from = vi.fn().mockReturnValue({ where });
    const select = vi.fn().mockReturnValue({ from });
    const db = { select } as unknown as Parameters<typeof loadSnapshot>[0];

    const result = await loadSnapshot(db, BOARD_ID);

    expect(result).toBeNull();
  });
});

describe("saveSnapshot", () => {
  // saveSnapshot must be an idempotent UPSERT by board_id (one row per board, ADR-0007): insert
  // then onConflictDoUpdate, refreshing `snapshot` + `updated_at`.
  function mockInsertDb() {
    const onConflictDoUpdate = vi.fn().mockResolvedValue(undefined);
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    const insert = vi.fn().mockReturnValue({ values });
    const db = { insert } as unknown as Parameters<typeof saveSnapshot>[0];
    return { db, insert, values, onConflictDoUpdate };
  }

  it("inserts the snapshot keyed by boardId", async () => {
    const { db, insert, values } = mockInsertDb();
    const snapshot = sampleSnapshot();

    await saveSnapshot(db, BOARD_ID, snapshot);

    expect(insert).toHaveBeenCalledTimes(1);
    const inserted = values.mock.calls[0]?.[0] as { boardId: string; snapshot: RoomSnapshot };
    expect(inserted.boardId).toBe(BOARD_ID);
    expect(inserted.snapshot).toEqual(snapshot);
  });

  it("upserts (onConflictDoUpdate) so repeated saves for the same board stay idempotent", async () => {
    const { db, onConflictDoUpdate } = mockInsertDb();

    await saveSnapshot(db, BOARD_ID, sampleSnapshot());

    // The conflict target must be the board_id primary key, and the update set must refresh the
    // snapshot (and updated_at) — proving a second save overwrites rather than erroring/duplicating.
    expect(onConflictDoUpdate).toHaveBeenCalledTimes(1);
    const config = onConflictDoUpdate.mock.calls[0]?.[0] as {
      target: unknown;
      set: { snapshot?: unknown; updatedAt?: unknown };
    };
    expect(config.target).toBeDefined();
    expect(config.set.snapshot).toBeDefined();
  });
});

describe("createSnapshotPersister (debounced save, AC-5.1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not save immediately on a change — it debounces", () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const persister = createSnapshotPersister({ save });

    persister.scheduleSave();
    expect(save).not.toHaveBeenCalled();

    // Just before the debounce window closes — still no save.
    vi.advanceTimersByTime(SNAPSHOT_DEBOUNCE_MS - 1);
    expect(save).not.toHaveBeenCalled();
  });

  it("saves exactly once after the debounce window elapses", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const persister = createSnapshotPersister({ save });

    persister.scheduleSave();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);

    expect(save).toHaveBeenCalledTimes(1);
  });

  it("debounces within ~2s: bursts of changes coalesce into a single save (AC-5.1)", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const persister = createSnapshotPersister({ save });

    // A burst of rapid changes, each well within the debounce window.
    for (let i = 0; i < 10; i++) {
      persister.scheduleSave();
      vi.advanceTimersByTime(50);
    }
    expect(save).not.toHaveBeenCalled();

    // After the last change settles, exactly one save fires — and within the 2s budget.
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(1);
    expect(SNAPSHOT_DEBOUNCE_MS).toBeLessThanOrEqual(2000);
  });

  it("flush() persists immediately (pending) and cancels the pending debounce (eviction seam)", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const persister = createSnapshotPersister({ save });

    persister.scheduleSave();
    await persister.flush();
    expect(save).toHaveBeenCalledTimes(1);

    // The pending timer must have been cancelled — advancing time does not fire a second save.
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("flush() with nothing pending is a no-op (no spurious save)", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const persister = createSnapshotPersister({ save });

    await persister.flush();
    expect(save).not.toHaveBeenCalled();
  });

  it("a save scheduled after a flush still debounces and fires", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const persister = createSnapshotPersister({ save });

    persister.scheduleSave();
    await persister.flush();
    expect(save).toHaveBeenCalledTimes(1);

    persister.scheduleSave();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("flush() awaits a debounced save that has already STARTED (no false 'done', AC-5.2)", async () => {
    // A save whose write we can hold open, to model an in-flight DB write when flush() is called.
    let resolveSave!: () => void;
    const save = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveSave = r;
        }),
    );
    const persister = createSnapshotPersister({ save });

    // The debounce timer fires -> save() STARTS but does not resolve (write in flight).
    persister.scheduleSave();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(1);

    // flush() must AWAIT the in-flight write, not return immediately (which the old `!pending`
    // short-circuit did). Prove it: the flush promise stays unsettled until we resolve the write.
    let flushed = false;
    const flushing = persister.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false); // still blocked on the in-flight write

    resolveSave();
    await flushing;
    expect(flushed).toBe(true);
    // No second save was spuriously issued — flush only awaited the one already running.
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("flush() drains a change scheduled WHILE the previous write was in flight (AC-5.2 trailing edit)", async () => {
    // Two writes: the first we hold open; a fresh change arrives during it; flush must persist BOTH
    // so the durable state reflects the last scheduled change (the trailing-edit window).
    const resolvers: Array<() => void> = [];
    const save = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolvers.push(r);
        }),
    );
    const persister = createSnapshotPersister({ save });

    // First debounced save starts (in flight).
    persister.scheduleSave();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(1);

    // A new change lands while that first write is still running.
    persister.scheduleSave();

    let flushed = false;
    const flushing = persister.flush().then(() => {
      flushed = true;
    });

    // Resolve the first write; flush must then issue + await the SECOND (the mid-write change).
    // Yield the microtask queue enough times for the flush loop to advance to the second runSave
    // (fake timers don't fake microtasks, so Promise.resolve() still drains normally here).
    resolvers[0]?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(2);
    expect(flushed).toBe(false); // still blocked on the second write

    resolvers[1]?.();
    await flushing;
    expect(flushed).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("a debounced save that REJECTS does not throw an unhandled rejection (server stays up)", async () => {
    // A scheduled save can fail transiently (e.g. a board deleted mid-session → FK violation). The
    // sync server is a long-lived process: an unhandled rejection from the debounce-timer path would
    // crash it (and every other board's room). The persister must swallow the rejection internally.
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const save = vi.fn().mockRejectedValue(new Error("FK violation"));
      const onError = vi.fn();
      const persister = createSnapshotPersister({ save, onError });

      persister.scheduleSave();
      await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
      // Let the rejected promise settle + any unhandledRejection fire.
      for (let i = 0; i < 5; i++) await Promise.resolve();

      expect(save).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
      // The failure is surfaced via the optional onError hook, not swallowed silently.
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
