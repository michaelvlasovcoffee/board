import { desc, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { newBoardId } from "@/lib/boards/schema";
import type * as schema from "@/lib/db/schema";
import { type Board, boards } from "@/lib/db/schema";

// T1.2 — db-injectable CRUD for board metadata (ARCHITECTURE §2: the web app owns metadata, never
// canvas state). Functions take the db handle so they can be unit-tested with a mock in the
// connection-less `verify` lane and integration-tested against live Postgres (ADR-0004).
// SERVER-ONLY (imports lib/db/schema -> the shared client surface); never reach a 'use client' file.

// The injectable handle: the shared Drizzle client, or any compatible (mock) implementing the
// query surface these functions use.
type BoardsDb = PostgresJsDatabase<typeof schema>;

/**
 * Create a board with a freshly minted unguessable id (AC-1.1). `name` is optional; when omitted
 * the DB default ('Untitled board') applies. Returns the inserted row.
 */
export async function createBoard(db: BoardsDb, input: { name?: string }): Promise<Board> {
  const values =
    input.name === undefined ? { id: newBoardId() } : { id: newBoardId(), name: input.name };
  const [row] = await db.insert(boards).values(values).returning();
  // `returning()` on a single-row insert always yields exactly one row.
  if (!row) {
    throw new Error("createBoard: insert returned no row");
  }
  return row;
}

/**
 * Read a single board's metadata by id (AC-1.5). Returns the matching row, or `undefined` when no
 * board has that id — the board route maps that to the 404 'board not found' view. Read-only: it
 * does NOT touch last_opened_at (that write belongs to the real open flow in T2.1).
 */
export async function getBoard(db: BoardsDb, id: string): Promise<Board | undefined> {
  const [row] = await db.select().from(boards).where(eq(boards.id, id));
  return row;
}

/**
 * List boards most-recently-opened first (AC-1.2). Never-opened boards have a NULL last_opened_at,
 * so we order by COALESCE(last_opened_at, updated_at) DESC — opened boards float by open time,
 * never-opened boards fall back to recency rather than sinking to the bottom.
 */
export async function listBoards(db: BoardsDb): Promise<Board[]> {
  return db
    .select()
    .from(boards)
    .orderBy(desc(sql`coalesce(${boards.lastOpenedAt}, ${boards.updatedAt})`));
}

/**
 * Rename a board: persist the new name and bump updated_at (AC-1.3). Returns the updated row, or
 * `undefined` when no board has that id (the route maps that to 404).
 */
export async function renameBoard(
  db: BoardsDb,
  id: string,
  name: string,
): Promise<Board | undefined> {
  const [row] = await db
    .update(boards)
    .set({ name, updatedAt: new Date() })
    .where(eq(boards.id, id))
    .returning();
  return row;
}

/**
 * Delete a board (AC-1.4). The board_snapshots FK is ON DELETE CASCADE, so the persisted canvas
 * state is removed with it. Returns true if a row was deleted, false if none matched (-> 404).
 */
export async function deleteBoard(db: BoardsDb, id: string): Promise<boolean> {
  const deleted = await db.delete(boards).where(eq(boards.id, id)).returning({ id: boards.id });
  return deleted.length > 0;
}
