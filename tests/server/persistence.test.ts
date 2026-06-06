import type { RoomSnapshot } from "@tldraw/sync-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSnapshotPersister,
  loadSnapshot,
  SNAPSHOT_DEBOUNCE_MS,
  saveSnapshot,
} from "@/server/persistence";
import { MAX_SNAPSHOT_BYTES, MAX_WS_MESSAGE_BYTES, snapshotByteLength } from "@/server/security";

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

  it("refuses to persist a snapshot over the FULL-DOCUMENT bound (T5.1 size bound, NFR-4)", async () => {
    const { db, insert } = mockInsertDb();
    // A snapshot whose JSON byte length exceeds MAX_SNAPSHOT_BYTES — the full-document save cap, which
    // is DISTINCT from and far above the per-frame MAX_WS_MESSAGE_BYTES (ADR-0017 §3). A single blob one
    // byte past the bound is enough (the surrounding JSON only adds bytes). The string allocation is
    // one-shot and freed when the test ends; the byte-length math itself is covered in security.test.ts.
    const oversized = {
      clock: 1,
      documents: [{ blob: "x".repeat(MAX_SNAPSHOT_BYTES + 1) }],
    } as never;

    await expect(saveSnapshot(db, BOARD_ID, oversized)).rejects.toThrow(/exceeds the max size/);
    // It must be refused BEFORE any DB write — nothing reaches Postgres.
    expect(insert).not.toHaveBeenCalled();
  });

  it("PERSISTS an inline-base64 board that exceeds the per-frame cap but is under the snapshot bound", async () => {
    const { db, insert, values } = mockInsertDb();
    // The regression this split fixes: BoardCanvas embeds images inline (base64), so a board with a
    // couple of pasted images can exceed the 8 MiB per-frame cap (MAX_WS_MESSAGE_BYTES) while remaining
    // a perfectly legitimate document. It MUST still persist — otherwise the save throws, the persister
    // swallows it, and every later edit is silently lost on eviction.
    const inlineImageBoard = {
      clock: 1,
      documents: [{ blob: "x".repeat(12 * 1024 * 1024) }],
    } as never;
    // Guard the premise: this board really does exceed the per-frame cap but stay under the snapshot
    // cap. If a future bump shrinks the gap between the two bounds, this fails loudly instead of going
    // vacuously green.
    expect(snapshotByteLength(inlineImageBoard)).toBeGreaterThan(MAX_WS_MESSAGE_BYTES);
    expect(snapshotByteLength(inlineImageBoard)).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);

    await saveSnapshot(db, BOARD_ID, inlineImageBoard);

    expect(insert).toHaveBeenCalledTimes(1);
    const inserted = values.mock.calls[0]?.[0] as { snapshot: unknown };
    expect(inserted.snapshot).toEqual(inlineImageBoard);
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

  it("flush() ALWAYS performs a final save, even with nothing pending (durability barrier, AC-5.2)", async () => {
    // The microtask-deferred-onChange guard (review finding): tldraw delivers the storage onChange
    // (-> scheduleSave) via @tldraw/sync-core's MicrotaskNotifier, i.e. on a LATER microtask, not
    // synchronously with the edit. On a same-macrotask eviction `pending` can still be false even
    // though the document just changed. A `pending`-gated flush would drop that final edit. flush()
    // must therefore read the live snapshot UNCONDITIONALLY — so an idle flush still saves exactly
    // once, capturing the true current state before the room is released.
    const save = vi.fn().mockResolvedValue(undefined);
    const persister = createSnapshotPersister({ save });

    await persister.flush();
    expect(save).toHaveBeenCalledTimes(1);

    // No timer was armed, so nothing else fires after the unconditional final save.
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("flush() persists a change delivered AFTER scheduleSave (microtask-deferred onChange race)", async () => {
    // Directly model the lost-edit race: the storage change signal arrives on a later microtask
    // (tldraw's MicrotaskNotifier wraps the listener in queueMicrotask), but eviction's flush() runs
    // in the SAME macrotask, BEFORE scheduleSave() has armed `pending`. The unconditional final save
    // must still persist the current state — proven here by deferring scheduleSave() a microtask and
    // flushing immediately. With the old `pending || inFlight` guard this saved 0 times (lost edit).
    const save = vi.fn().mockResolvedValue(undefined);
    const persister = createSnapshotPersister({ save });

    // The onChange microtask has NOT drained yet when flush() is invoked in the same macrotask.
    queueMicrotask(() => persister.scheduleSave());
    await persister.flush();

    // The final state was committed regardless of whether scheduleSave() had run first.
    expect(save).toHaveBeenCalledTimes(1);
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

  it("flush() awaits a debounced save that has already STARTED before its final save (no false 'done', AC-5.2)", async () => {
    // A save whose write we can hold open, to model an in-flight DB write when flush() is called.
    // Each call resolves via its own deferred resolver so we can settle them independently.
    const resolvers: Array<() => void> = [];
    const save = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolvers.push(r);
        }),
    );
    const persister = createSnapshotPersister({ save });

    // The debounce timer fires -> save() STARTS but does not resolve (write in flight).
    persister.scheduleSave();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(1);

    // flush() must AWAIT the in-flight write before it commits the final state — it must NOT return
    // while a write is still running. Prove it: the flush promise stays unsettled until the in-flight
    // write (and then the final save flush issues) resolve.
    let flushed = false;
    const flushing = persister.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false); // still blocked on the in-flight write

    // Resolve the in-flight write; flush then issues exactly ONE final save (the durability barrier).
    resolvers[0]?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(2);
    expect(flushed).toBe(false); // still blocked on the final save

    resolvers[1]?.();
    await flushing;
    expect(flushed).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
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

    // Resolve the first write; flush awaits it, cancels the re-armed debounce timer, then issues +
    // awaits the SECOND save (the unconditional final save, which captures the mid-write change).
    // Yield the microtask queue enough times for flush to advance to that second runSave (fake timers
    // don't fake microtasks, so Promise.resolve() still drains normally here).
    resolvers[0]?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(2);
    expect(flushed).toBe(false); // still blocked on the second write

    resolvers[1]?.();
    await flushing;
    expect(flushed).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("emits a structured SUCCESS hook on a completed save (the persist-success half of NFR-6)", async () => {
    // T5.3 (NFR-6): the 'persist success' half — today only failures log. createSnapshotPersister now
    // accepts an optional onSuccess hook the server routes to a structured `snapshot_saved` log. A
    // completed debounced save must fire it exactly once.
    const save = vi.fn().mockResolvedValue(undefined);
    const onSuccess = vi.fn();
    const persister = createSnapshotPersister({ save, onSuccess });

    persister.scheduleSave();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);

    expect(save).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it("does NOT call onSuccess when the save fails — only onError fires (NFR-6.c)", async () => {
    const save = vi.fn().mockRejectedValue(new Error("FK violation"));
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const persister = createSnapshotPersister({ save, onSuccess, onError });

    persister.scheduleSave();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    for (let i = 0; i < 5; i++) await Promise.resolve();

    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("flush()'s FINAL save failure is routed to onError (the eviction/last-leave persist is observable, NFR-6)", async () => {
    // The most consequential persist in the system is the eviction flush (the last-user-leave write
    // that commits the departing session's final edits). Before this fix flush() ended with
    // `runSave().catch(() => {})`, so a failing final persist (e.g. board deleted mid-session → FK
    // violation) was SILENTLY swallowed — no snapshot_save_failed log — defeating NFR-6 on the path
    // that matters most. flush() must route that rejection through onError, symmetric with the
    // debounce-timer path and with onSuccess (which already fires on the flush path).
    const save = vi.fn().mockRejectedValue(new Error("FK violation"));
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const persister = createSnapshotPersister({ save, onSuccess, onError });

    await persister.flush();

    expect(save).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it("flush() still RESOLVES (never rejects) when its final save fails — the eviction path must not break (T5.2)", async () => {
    // The flush-failure log must NOT come at the cost of the eviction durability barrier: routing the
    // rejection through onError must still SWALLOW it so flush() resolves. A transient DB error must
    // never reject the eviction path (the registry awaits flush() on last-leave; a rejection there
    // would surface as an unhandled rejection and could crash the long-lived process).
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const save = vi.fn().mockRejectedValue(new Error("FK violation"));
      const onError = vi.fn();
      const persister = createSnapshotPersister({ save, onError });

      // flush() must resolve, not reject, even though the underlying save rejected.
      await expect(persister.flush()).resolves.toBeUndefined();
      for (let i = 0; i < 5; i++) await Promise.resolve();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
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
