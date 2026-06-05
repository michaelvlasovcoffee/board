import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { DELETE, PATCH } from "@/app/api/boards/[id]/route";
import { GET, POST } from "@/app/api/boards/route";
import { getBoard } from "@/lib/boards/service";
import { db } from "@/lib/db";
import type { Board } from "@/lib/db/schema";
import { boardSnapshots, boards } from "@/lib/db/schema";

// T1.2 — full round-trips through the route handlers against the LIVE Postgres on :5432.
// Gated by DATABASE_URL so the connection-less `npm run verify` lane skips it (ADR-0003/0004).
// Each test mints its own ids and cleans up only its own rows (NEVER db:reset/truncate).

const hasDb = Boolean(process.env.DATABASE_URL);

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// Track ids created during the run so we can guarantee cleanup even on failure.
const createdIds = new Set<string>();

async function cleanup(): Promise<void> {
  for (const id of createdIds) {
    await db.delete(boards).where(eq(boards.id, id));
  }
  createdIds.clear();
}

describe.skipIf(!hasDb)("Boards API integration (live Postgres)", () => {
  afterAll(async () => {
    await cleanup();
  });

  it("POST /api/boards creates a board with a 21-char id and returns 201 (AC-1.1)", async () => {
    const res = await POST(jsonRequest("http://test/api/boards", "POST", { name: "My board" }));
    expect(res.status).toBe(201);
    const board = (await res.json()) as Board;
    createdIds.add(board.id);

    expect(board.id).toHaveLength(21);
    expect(board.name).toBe("My board");
    expect(board.createdAt).toBeTruthy();
    expect(board.updatedAt).toBeTruthy();
  });

  it("POST with no body defaults the name to 'Untitled board'", async () => {
    const res = await POST(jsonRequest("http://test/api/boards", "POST", {}));
    expect(res.status).toBe(201);
    const board = (await res.json()) as Board;
    createdIds.add(board.id);
    expect(board.name).toBe("Untitled board");
  });

  it("GET /api/boards lists boards most-recently-opened first (AC-1.2)", async () => {
    // Older board: opened in the past.
    const older = await POST(jsonRequest("http://test/api/boards", "POST", { name: "older" }));
    const olderBoard = (await older.json()) as Board;
    createdIds.add(olderBoard.id);
    // Newer board: opened just now.
    const newer = await POST(jsonRequest("http://test/api/boards", "POST", { name: "newer" }));
    const newerBoard = (await newer.json()) as Board;
    createdIds.add(newerBoard.id);

    // Make MRU ordering deterministic: set differing last_opened_at.
    await db
      .update(boards)
      .set({ lastOpenedAt: new Date(Date.now() - 60_000) })
      .where(eq(boards.id, olderBoard.id));
    await db.update(boards).set({ lastOpenedAt: new Date() }).where(eq(boards.id, newerBoard.id));

    const res = await GET();
    expect(res.status).toBe(200);
    const list = (await res.json()) as Board[];
    const olderIdx = list.findIndex((b) => b.id === olderBoard.id);
    const newerIdx = list.findIndex((b) => b.id === newerBoard.id);
    expect(olderIdx).toBeGreaterThanOrEqual(0);
    expect(newerIdx).toBeGreaterThanOrEqual(0);
    // Most-recently-opened (newer) sorts before older.
    expect(newerIdx).toBeLessThan(olderIdx);
  });

  it("GET orders never-opened boards by updated_at via COALESCE (MRU fallback)", async () => {
    const a = await POST(jsonRequest("http://test/api/boards", "POST", { name: "a" }));
    const boardA = (await a.json()) as Board;
    createdIds.add(boardA.id);
    const b = await POST(jsonRequest("http://test/api/boards", "POST", { name: "b" }));
    const boardB = (await b.json()) as Board;
    createdIds.add(boardB.id);

    // Neither opened; boardA bumped to be most recently updated.
    await db.update(boards).set({ updatedAt: new Date() }).where(eq(boards.id, boardA.id));

    const res = await GET();
    const list = (await res.json()) as Board[];
    const idxA = list.findIndex((x) => x.id === boardA.id);
    const idxB = list.findIndex((x) => x.id === boardB.id);
    expect(idxA).toBeLessThan(idxB);
  });

  it("PATCH /api/boards/[id] renames and a later GET reflects it (AC-1.3)", async () => {
    const created = await POST(jsonRequest("http://test/api/boards", "POST", { name: "before" }));
    const board = (await created.json()) as Board;
    createdIds.add(board.id);

    const res = await PATCH(
      jsonRequest(`http://test/api/boards/${board.id}`, "PATCH", { name: "after" }),
      { params: Promise.resolve({ id: board.id }) },
    );
    expect(res.status).toBe(200);
    const updated = (await res.json()) as Board;
    expect(updated.name).toBe("after");
    expect(new Date(updated.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(board.updatedAt).getTime(),
    );

    const listRes = await GET();
    const list = (await listRes.json()) as Board[];
    expect(list.find((x) => x.id === board.id)?.name).toBe("after");
  });

  it("PATCH on an unknown id returns 404 (AC-1.3)", async () => {
    const res = await PATCH(
      jsonRequest("http://test/api/boards/aaaaaaaaaaaaaaaaaaaaa", "PATCH", { name: "x" }),
      { params: Promise.resolve({ id: "aaaaaaaaaaaaaaaaaaaaa" }) },
    );
    expect(res.status).toBe(404);
  });

  it("PATCH with a malformed id returns 400", async () => {
    const res = await PATCH(jsonRequest("http://test/api/boards/short", "PATCH", { name: "x" }), {
      params: Promise.resolve({ id: "short" }),
    });
    expect(res.status).toBe(400);
  });

  it("PATCH with an invalid name returns 400", async () => {
    const created = await POST(jsonRequest("http://test/api/boards", "POST", {}));
    const board = (await created.json()) as Board;
    createdIds.add(board.id);

    const res = await PATCH(
      jsonRequest(`http://test/api/boards/${board.id}`, "PATCH", { name: "   " }),
      { params: Promise.resolve({ id: board.id }) },
    );
    expect(res.status).toBe(400);
  });

  it("DELETE removes the board AND cascades its snapshot, returns 204 (AC-1.4)", async () => {
    const created = await POST(jsonRequest("http://test/api/boards", "POST", { name: "doomed" }));
    const board = (await created.json()) as Board;

    // Seed a snapshot row so we can assert the FK cascade.
    await db.insert(boardSnapshots).values({
      boardId: board.id,
      snapshot: { store: {}, schema: {} },
    });

    const res = await DELETE(jsonRequest(`http://test/api/boards/${board.id}`, "DELETE"), {
      params: Promise.resolve({ id: board.id }),
    });
    expect(res.status).toBe(204);

    const remainingBoards = await db.select().from(boards).where(eq(boards.id, board.id));
    expect(remainingBoards).toHaveLength(0);

    const remainingSnapshots = await db
      .select()
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, board.id));
    expect(remainingSnapshots).toHaveLength(0);

    // A subsequent GET no longer lists it.
    const listRes = await GET();
    const list = (await listRes.json()) as Board[];
    expect(list.find((x) => x.id === board.id)).toBeUndefined();
  });

  it("DELETE on an unknown id returns 404 (AC-1.4)", async () => {
    const res = await DELETE(
      jsonRequest("http://test/api/boards/bbbbbbbbbbbbbbbbbbbbb", "DELETE"),
      { params: Promise.resolve({ id: "bbbbbbbbbbbbbbbbbbbbb" }) },
    );
    expect(res.status).toBe(404);
  });

  it("DELETE with a malformed id returns 400", async () => {
    const res = await DELETE(jsonRequest("http://test/api/boards/bad!", "DELETE"), {
      params: Promise.resolve({ id: "bad!" }),
    });
    expect(res.status).toBe(400);
  });

  it("getBoard returns an inserted row by id and undefined for an absent id (AC-1.5)", async () => {
    const created = await POST(jsonRequest("http://test/api/boards", "POST", { name: "findme" }));
    const board = (await created.json()) as Board;
    createdIds.add(board.id);

    const found = await getBoard(db, board.id);
    expect(found?.id).toBe(board.id);
    expect(found?.name).toBe("findme");

    const absent = await getBoard(db, "ccccccccccccccccccccc");
    expect(absent).toBeUndefined();
  });
});
