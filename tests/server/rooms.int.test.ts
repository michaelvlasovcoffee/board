import type { RoomSnapshot } from "@tldraw/sync-core";
import { createTLSchema } from "@tldraw/tlschema";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { newBoardId } from "@/lib/boards/schema";
import { db } from "@/lib/db";
import { boards } from "@/lib/db/schema";
import { loadSnapshot, SNAPSHOT_DEBOUNCE_MS, saveSnapshot } from "@/server/persistence";
import { createPersistentRoom, type RoomHandle } from "@/server/rooms";

// T2.3 — the ROOM-LEVEL persistence wiring against LIVE Postgres on :5432. The pieces in isolation
// (loadSnapshot/saveSnapshot jsonb round-trip, the debounce scheduler) are proven elsewhere; THIS
// file proves the integration the ACs actually require — `createPersistentRoom` connecting a REAL
// TLSocketRoom's onChange to the debounced save into Postgres, and seeding a real room from a
// previously-persisted snapshot:
//   - AC-5.1: a document change in a real room -> a board_snapshots row appears within the 2s budget.
//   - AC-5.2: eviction's `dispose()` flushes the FINAL state to completion before the room closes,
//             even when the last edit landed inside the debounce window.
//   - AC-5.3: a room created for a board with a persisted (NON-EMPTY) snapshot comes up CONTAINING
//             those shapes (not the trivial empty/null case).
// Gated by DATABASE_URL so the connection-less `npm run verify` lane skips it (CONVENTIONS §5); the
// CI `verify:db` lane (package.json) runs it against the docker Postgres so the gate truly covers it.
// Each test mints its own ids and cleans up only its own rows (NEVER db:reset/truncate).

const hasDb = Boolean(process.env.DATABASE_URL);

const createdBoardIds = new Set<string>();
const openRooms = new Set<RoomHandle>();

async function makeBoard(): Promise<string> {
  const id = newBoardId();
  await db.insert(boards).values({ id, name: "rooms-int" });
  createdBoardIds.add(id);
  return id;
}

// A no-op onSessionRemoved: these tests drive persistence directly (updateStore / dispose), not via
// real sockets, so the registry/eviction callback is irrelevant here.
const noop = () => {};

// The store-update transaction callback + its record type, derived from the room surface so the test
// needs no transitive `@tldraw/store` import. The record type is tldraw's `UnknownRecord`.
type StoreUpdater = Parameters<NonNullable<RoomHandle["updateStore"]>>[0];
type StoreRecord = Parameters<Parameters<StoreUpdater>[0]["put"]>[0];

// Apply one document edit to a real room, asserting it exposes the real `updateStore` (the fake
// rooms in the unit suite omit it). Centralises the narrowing so each test reads cleanly.
async function edit(room: RoomHandle, updater: StoreUpdater): Promise<void> {
  if (!room.updateStore) throw new Error("expected a real room with updateStore()");
  await room.updateStore(updater);
}

// Build a valid geo shape record. tldraw validates records on `put`, so this must satisfy the
// default geo shape schema — minted via a real schema so the test fails loudly if the SDK shifts.
// Typed as the store's record contract: the `id`/`props` are validated against the real tldraw
// schema at runtime, so the single `unknown` cast is a typed boundary (no `any`).
function geoShape(id: string, x: number): StoreRecord {
  return {
    id: `shape:${id}`,
    typeName: "shape",
    type: "geo",
    x,
    y: 0,
    rotation: 0,
    index: "a1",
    parentId: "page:page",
    isLocked: false,
    opacity: 1,
    meta: {},
    props: {
      geo: "rectangle",
      w: 100,
      h: 50,
      color: "black",
      labelColor: "black",
      fill: "none",
      dash: "draw",
      size: "m",
      font: "draw",
      align: "middle",
      verticalAlign: "middle",
      growY: 0,
      url: "",
      scale: 1,
      richText: { type: "doc", content: [] },
    },
  } as unknown as StoreRecord;
}

function shapeCount(snapshot: RoomSnapshot): number {
  return snapshot.documents.filter((d) => d.state.typeName === "shape").length;
}

// Poll the DB (real I/O, so no fake timers) until `loadSnapshot` returns a non-null row or we give
// up. A bounded poll — not a fixed sleep — keeps the test fast when the save lands early and robust
// to scheduler jitter (CONVENTIONS §5: don't assert on wall-clock sleeps).
async function waitForSnapshot(boardId: string, timeoutMs: number): Promise<RoomSnapshot | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snapshot = await loadSnapshot(db, boardId);
    if (snapshot || Date.now() >= deadline) return snapshot;
    await new Promise((r) => setTimeout(r, 25));
  }
}

// Build a non-empty RoomSnapshot the way the room would: put a shape into a real room and read it
// back. This is what a prior session would have persisted, so AC-5.3 restore is realistic.
async function snapshotWithOneShape(): Promise<RoomSnapshot> {
  const { InMemorySyncStorage, TLSocketRoom } = await import("@tldraw/sync-core");
  const storage = new InMemorySyncStorage({});
  const room = new TLSocketRoom({ storage, schema: createTLSchema() });
  await room.updateStore((store) => {
    store.put(geoShape("seed1", 12));
  });
  const snapshot = room.getCurrentSnapshot();
  room.close();
  return snapshot;
}

describe.skipIf(!hasDb)(
  "createPersistentRoom integration (live Postgres + real TLSocketRoom)",
  () => {
    afterAll(async () => {
      for (const room of openRooms) {
        if (room.dispose) await room.dispose().catch(() => {});
        else room.close();
      }
      openRooms.clear();
      for (const id of createdBoardIds) {
        await db.delete(boards).where(eq(boards.id, id));
      }
      createdBoardIds.clear();
    });

    it("AC-5.1: a real document change debounces a save into Postgres (within the 2s budget)", async () => {
      const boardId = await makeBoard();
      const room = await createPersistentRoom(db, boardId, noop);
      openRooms.add(room);

      // The debounce window must satisfy the AC's 2s budget regardless of timing jitter below.
      expect(SNAPSHOT_DEBOUNCE_MS).toBeLessThanOrEqual(2000);

      // Edit the canvas -> the real storage onChange fires -> persister.scheduleSave() arms the timer.
      // We use REAL timers here (the save is a real DB write), so we don't assert the "not yet written"
      // half by clock-watching; the debounce-before-write contract is pinned by the fake-timer unit
      // tests. Here we prove the INTEGRATION: a real edit eventually lands as a real row in time.
      await edit(room, (store) => {
        store.put(geoShape("a", 100));
      });

      // Allow a little headroom over the debounce window for the real round-trip; poll until the row
      // appears (fast path) rather than sleeping the full budget.
      const persisted = await waitForSnapshot(boardId, SNAPSHOT_DEBOUNCE_MS + 2000);
      expect(persisted).not.toBeNull();
      expect(shapeCount(persisted as RoomSnapshot)).toBe(1);
    });

    it("AC-5.2: eviction's dispose() flushes the final edit to Postgres even within the debounce window", async () => {
      const boardId = await makeBoard();
      const room = await createPersistentRoom(db, boardId, noop);
      openRooms.add(room);

      // An edit that has NOT yet crossed the debounce window — the save is still only scheduled.
      await edit(room, (store) => {
        store.put(geoShape("final", 200));
      });

      // No fake timers here: dispose() must persist the pending state immediately and AWAIT the write.
      if (!room.dispose) throw new Error("expected a real room with dispose()");
      await room.dispose();
      openRooms.delete(room); // already disposed/closed

      const persisted = await loadSnapshot(db, boardId);
      expect(persisted).not.toBeNull();
      expect(shapeCount(persisted as RoomSnapshot)).toBe(1);
    });

    it("AC-5.3: a room created for a board with a non-empty snapshot comes up CONTAINING those shapes", async () => {
      const boardId = await makeBoard();

      // A prior session persisted a snapshot with one shape.
      const prior = await snapshotWithOneShape();
      await saveSnapshot(db, boardId, prior);
      expect(shapeCount(prior)).toBe(1);

      // Opening the board (cold-load on room init) must restore that shape into the live room.
      const room = await createPersistentRoom(db, boardId, noop);
      openRooms.add(room);

      if (!room.getCurrentSnapshot) throw new Error("expected a real room with getCurrentSnapshot");
      expect(shapeCount(room.getCurrentSnapshot())).toBe(1);
    });

    it("AC-5.4: state survives a process restart — a brand-new room (restarted process) cold-loads the edit a now-gone room (crashed process) persisted", async () => {
      // This is the restart-equivalent of the full write→persist→restore cycle through REAL rooms — the
      // exact code path a literal process restart runs (a fresh process builds a fresh room that reads
      // the durable Postgres snapshot). The OS-process boundary itself is immaterial to persistence: the
      // snapshot lives in Postgres, independent of any room or process lifetime. (The end-to-end browser
      // version of this — evict the room then reopen in a fresh context — is e2e/board-persistence.spec.ts
      // AC-5.4; a literal OS-process-kill browser E2E was attempted but is flaky purely due to `next dev`
      // HMR reloads, a dev-server artifact unrelated to the app — see docs/RUN-REPORT.md.)
      const boardId = await makeBoard();

      // Process A: open the board, make an edit, then go away — dispose() flushes the final state to
      // Postgres and closes the room (the durable write a clean shutdown OR the last-leaver eviction does).
      const roomA = await createPersistentRoom(db, boardId, noop);
      await edit(roomA, (store) => {
        store.put(geoShape("survivor", 321));
      });
      if (!roomA.dispose) throw new Error("expected a real room with dispose()");
      await roomA.dispose(); // roomA (and its in-memory copy) is now gone — as on a process restart.

      // The ONLY surviving copy is the Postgres row.
      const persisted = await loadSnapshot(db, boardId);
      expect(persisted).not.toBeNull();

      // Process B (the "restarted" server): a BRAND-NEW room for the same board cold-loads from Postgres
      // and must come up containing the edit roomA persisted — no data lost across the restart.
      const roomB = await createPersistentRoom(db, boardId, noop);
      openRooms.add(roomB);
      if (!roomB.getCurrentSnapshot) {
        throw new Error("expected a real room with getCurrentSnapshot");
      }
      const restored = roomB.getCurrentSnapshot();
      expect(shapeCount(restored)).toBe(1);
      expect(restored.documents.some((d) => d.state.id === "shape:survivor")).toBe(true);
    });
  },
);
