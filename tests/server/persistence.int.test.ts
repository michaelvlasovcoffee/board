import type { RoomSnapshot } from "@tldraw/sync-core";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { newBoardId } from "@/lib/boards/schema";
import { db } from "@/lib/db";
import { boardSnapshots, boards } from "@/lib/db/schema";
import { loadSnapshot, saveSnapshot } from "@/server/persistence";

// T2.3 — persistence adapter against LIVE Postgres on :5432. Gated by DATABASE_URL so the
// connection-less `npm run verify` lane skips it (ADR-0003/0004). Proves the jsonb round-trip:
//   - saveSnapshot writes a board_snapshots row keyed by board_id (AC-5.1 durability).
//   - loadSnapshot reads back the EXACT snapshot (AC-5.3 "restore last persisted state on open").
//   - repeated saves UPSERT (one row per board, latest snapshot wins, updated_at advances).
// Each test mints its own ids and cleans up only its own rows (NEVER db:reset/truncate).

const hasDb = Boolean(process.env.DATABASE_URL);

const createdBoardIds = new Set<string>();

async function makeBoard(): Promise<string> {
  const id = newBoardId();
  await db.insert(boards).values({ id, name: "persistence-int" });
  createdBoardIds.add(id);
  return id;
}

// A non-trivial snapshot with a fake "shape" record so we prove nested JSON survives the round-trip.
function snapshotWithShape(clock: number): RoomSnapshot {
  return {
    clock,
    documents: [
      {
        lastChangedClock: clock,
        state: {
          id: "shape:abc123",
          typeName: "shape",
          type: "geo",
          x: 12,
          y: 34,
          props: { w: 100, h: 50, text: "héllo 🟦" },
        } as unknown as RoomSnapshot["documents"][number]["state"],
      },
    ],
  };
}

describe.skipIf(!hasDb)("Persistence adapter integration (live Postgres)", () => {
  afterAll(async () => {
    for (const id of createdBoardIds) {
      await db.delete(boards).where(eq(boards.id, id));
    }
    createdBoardIds.clear();
  });

  it("loadSnapshot returns null for a board with no persisted snapshot (fresh room)", async () => {
    const boardId = await makeBoard();
    expect(await loadSnapshot(db, boardId)).toBeNull();
  });

  it("saveSnapshot then loadSnapshot restores the exact snapshot (AC-5.3 round-trip)", async () => {
    const boardId = await makeBoard();
    const snapshot = snapshotWithShape(5);

    await saveSnapshot(db, boardId, snapshot);
    const loaded = await loadSnapshot(db, boardId);

    expect(loaded).toEqual(snapshot);
  });

  it("saveSnapshot upserts: a second save overwrites the first and advances updated_at (AC-5.1)", async () => {
    const boardId = await makeBoard();

    await saveSnapshot(db, boardId, snapshotWithShape(1));
    const [first] = await db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, boardId));

    await saveSnapshot(db, boardId, snapshotWithShape(2));
    const [second] = await db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, boardId));

    // Still exactly one row (UPSERT, not duplicate insert).
    const rows = await db.select().from(boardSnapshots).where(eq(boardSnapshots.boardId, boardId));
    expect(rows).toHaveLength(1);

    // Latest snapshot wins.
    expect((second?.snapshot as RoomSnapshot).clock).toBe(2);
    // updated_at advanced (or at least did not regress) on the overwrite.
    expect(new Date(second?.updatedAt ?? 0).getTime()).toBeGreaterThanOrEqual(
      new Date(first?.updatedAt ?? 0).getTime(),
    );

    // And loadSnapshot reflects the latest.
    expect((await loadSnapshot(db, boardId))?.clock).toBe(2);
  });

  it("deleting the board cascades its snapshot away (FK ON DELETE CASCADE)", async () => {
    const boardId = await makeBoard();
    await saveSnapshot(db, boardId, snapshotWithShape(9));

    await db.delete(boards).where(eq(boards.id, boardId));
    createdBoardIds.delete(boardId);

    const rows = await db.select().from(boardSnapshots).where(eq(boardSnapshots.boardId, boardId));
    expect(rows).toHaveLength(0);
  });
});
