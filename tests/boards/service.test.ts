import { describe, expect, it, vi } from "vitest";
import {
  createBoard,
  deleteBoard,
  getBoard,
  listBoards,
  listBoardsByIds,
  renameBoard,
} from "@/lib/boards/service";
import type { Board } from "@/lib/db/schema";

// T1.2 — service logic with a MOCKED db handle. Always runs in `npm run verify` (no DB).
// Pins: createBoard mints an id + inserts and returns the row; listBoards orders MRU-first;
// renameBoard bumps updated_at + signals not-found; deleteBoard signals not-found. Live CRUD +
// cascade is exercised in tests/boards/api.int.test.ts (DATABASE_URL-gated).

function sampleBoard(overrides: Partial<Board> = {}): Board {
  const now = new Date();
  return {
    id: "abcdefghijklmnopqrstu",
    name: "Untitled board",
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: null,
    ...overrides,
  };
}

// Minimal fakes of the drizzle fluent chains the service uses. Each records what it was given
// so tests can assert intent (e.g. that an ORDER BY was issued) without a real database.

describe("createBoard", () => {
  it("inserts a row with a freshly minted 21-char id and returns the inserted board", async () => {
    const returnedRow = sampleBoard();
    const returning = vi.fn().mockResolvedValue([returnedRow]);
    const values = vi.fn().mockReturnValue({ returning });
    const insert = vi.fn().mockReturnValue({ values });
    const db = { insert } as unknown as Parameters<typeof createBoard>[0];

    const board = await createBoard(db, {});

    expect(insert).toHaveBeenCalledTimes(1);
    expect(values).toHaveBeenCalledTimes(1);
    const insertedValues = values.mock.calls[0]?.[0] as { id: string; name?: string };
    expect(insertedValues.id).toHaveLength(21);
    expect(board).toBe(returnedRow);
  });

  it("passes a provided name through to the insert", async () => {
    const returning = vi.fn().mockResolvedValue([sampleBoard({ name: "Roadmap" })]);
    const values = vi.fn().mockReturnValue({ returning });
    const insert = vi.fn().mockReturnValue({ values });
    const db = { insert } as unknown as Parameters<typeof createBoard>[0];

    await createBoard(db, { name: "Roadmap" });

    const insertedValues = values.mock.calls[0]?.[0] as { id: string; name?: string };
    expect(insertedValues.name).toBe("Roadmap");
  });
});

describe("listBoards", () => {
  it("selects boards ordered most-recently-opened first (COALESCE(last_opened_at, created_at) DESC)", async () => {
    const rows = [sampleBoard({ id: "aaaaaaaaaaaaaaaaaaaaa" })];
    const orderBy = vi.fn().mockResolvedValue(rows);
    const from = vi.fn().mockReturnValue({ orderBy });
    const select = vi.fn().mockReturnValue({ from });
    const db = { select } as unknown as Parameters<typeof listBoards>[0];

    const result = await listBoards(db);

    expect(select).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledTimes(1);
    expect(orderBy).toHaveBeenCalledTimes(1);
    // The ordering argument must be present (intent: MRU-first). Its concrete SQL (the COALESCE
    // fallback to created_at, and DESC order) is asserted end-to-end in the integration test.
    expect(orderBy.mock.calls[0]?.[0]).toBeDefined();
    expect(result).toBe(rows);
  });
});

describe("listBoardsByIds", () => {
  it("returns [] WITHOUT querying when ids is empty (never 'all boards')", async () => {
    const select = vi.fn();
    const db = { select } as unknown as Parameters<typeof listBoardsByIds>[0];

    const result = await listBoardsByIds(db, []);

    expect(result).toEqual([]);
    // Critical: an empty id set must not fall through to a global SELECT (capability leak, ADR-0008).
    expect(select).not.toHaveBeenCalled();
  });

  it("filters by the given ids (WHERE id IN …) and orders MRU-first", async () => {
    const rows = [sampleBoard({ id: "aaaaaaaaaaaaaaaaaaaaa" })];
    const orderBy = vi.fn().mockResolvedValue(rows);
    const where = vi.fn().mockReturnValue({ orderBy });
    const from = vi.fn().mockReturnValue({ where });
    const select = vi.fn().mockReturnValue({ from });
    const db = { select } as unknown as Parameters<typeof listBoardsByIds>[0];

    const result = await listBoardsByIds(db, ["aaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbb"]);

    expect(select).toHaveBeenCalledTimes(1);
    expect(where).toHaveBeenCalledTimes(1); // an id filter is applied (not a global select)
    expect(where.mock.calls[0]?.[0]).toBeDefined();
    expect(orderBy).toHaveBeenCalledTimes(1);
    expect(result).toBe(rows);
  });
});

describe("renameBoard", () => {
  it("updates name + bumps updated_at and returns the updated row", async () => {
    const updated = sampleBoard({ name: "New name" });
    const returning = vi.fn().mockResolvedValue([updated]);
    const where = vi.fn().mockReturnValue({ returning });
    const set = vi.fn().mockReturnValue({ where });
    const update = vi.fn().mockReturnValue({ set });
    const db = { update } as unknown as Parameters<typeof renameBoard>[0];

    const result = await renameBoard(db, "abcdefghijklmnopqrstu", "New name");

    const setArg = set.mock.calls[0]?.[0] as { name: string; updatedAt: unknown };
    expect(setArg.name).toBe("New name");
    // updated_at is bumped from the DB clock (sql`now()`), so it's a SQL expression, not a JS Date.
    expect(setArg.updatedAt).toBeDefined();
    expect(result).toBe(updated);
  });

  it("returns undefined when no row matches (not found)", async () => {
    const returning = vi.fn().mockResolvedValue([]);
    const where = vi.fn().mockReturnValue({ returning });
    const set = vi.fn().mockReturnValue({ where });
    const update = vi.fn().mockReturnValue({ set });
    const db = { update } as unknown as Parameters<typeof renameBoard>[0];

    const result = await renameBoard(db, "abcdefghijklmnopqrstu", "New name");
    expect(result).toBeUndefined();
  });
});

describe("getBoard", () => {
  it("selects from boards where id matches and returns the single row", async () => {
    const row = sampleBoard();
    const where = vi.fn().mockResolvedValue([row]);
    const from = vi.fn().mockReturnValue({ where });
    const select = vi.fn().mockReturnValue({ from });
    const db = { select } as unknown as Parameters<typeof getBoard>[0];

    const result = await getBoard(db, "abcdefghijklmnopqrstu");

    expect(select).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledTimes(1);
    expect(where).toHaveBeenCalledTimes(1);
    // The WHERE clause (intent: filter by id) is present; its concrete SQL is asserted in the
    // integration test.
    expect(where.mock.calls[0]?.[0]).toBeDefined();
    expect(result).toBe(row);
  });

  it("returns undefined when no row matches (unknown id -> 404 view)", async () => {
    const where = vi.fn().mockResolvedValue([]);
    const from = vi.fn().mockReturnValue({ where });
    const select = vi.fn().mockReturnValue({ from });
    const db = { select } as unknown as Parameters<typeof getBoard>[0];

    const result = await getBoard(db, "abcdefghijklmnopqrstu");
    expect(result).toBeUndefined();
  });
});

describe("deleteBoard", () => {
  it("deletes the row and returns true when a row was removed", async () => {
    const returning = vi.fn().mockResolvedValue([{ id: "abcdefghijklmnopqrstu" }]);
    const where = vi.fn().mockReturnValue({ returning });
    const del = vi.fn().mockReturnValue({ where });
    const db = { delete: del } as unknown as Parameters<typeof deleteBoard>[0];

    const result = await deleteBoard(db, "abcdefghijklmnopqrstu");
    expect(del).toHaveBeenCalledTimes(1);
    expect(result).toBe(true);
  });

  it("returns false when no row matched (not found)", async () => {
    const returning = vi.fn().mockResolvedValue([]);
    const where = vi.fn().mockReturnValue({ returning });
    const del = vi.fn().mockReturnValue({ where });
    const db = { delete: del } as unknown as Parameters<typeof deleteBoard>[0];

    const result = await deleteBoard(db, "abcdefghijklmnopqrstu");
    expect(result).toBe(false);
  });
});
