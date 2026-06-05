import { desc, eq, inArray, sql } from "drizzle-orm";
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

// Most-recently-opened-first ordering (AC-1.2). last_opened_at is written by touchBoardOpened on
// every open, so opened boards sort by open time; never-opened boards fall back to created_at — NOT
// updated_at — so that renaming a never-opened board (which bumps updated_at) does NOT reorder it as
// if it had been opened (ADR-0008; review minors #1/#2).
const MRU_ORDER = desc(sql`coalesce(${boards.lastOpenedAt}, ${boards.createdAt})`);

/**
 * List metadata for a specific set of board ids, most-recently-opened first (AC-1.2). This is the
 * user-facing list: the /boards page passes the client's KNOWN board ids (lib/boards/known.ts) so a
 * caller only ever sees boards it already holds the capability for (ADR-0008 — there is deliberately
 * NO "list all boards" function/endpoint, which would leak every capability id). Unknown ids are
 * silently ignored (a stale local id simply doesn't appear). An empty `ids` returns `[]`.
 */
export async function listBoardsByIds(db: BoardsDb, ids: string[]): Promise<Board[]> {
  if (ids.length === 0) {
    return [];
  }
  return db.select().from(boards).where(inArray(boards.id, ids)).orderBy(MRU_ORDER);
}

/**
 * Mark a board as opened NOW (AC-1.2 "most-recently-opened first"; ARCHITECTURE §5.1 step 1). Sets
 * last_opened_at from the DB clock so the board floats to the top of the opener's list and its row
 * shows a real "Opened …" time. Called by the board page when a board is successfully opened. No-op
 * for an unknown id. Idempotent.
 */
export async function touchBoardOpened(db: BoardsDb, id: string): Promise<void> {
  await db.update(boards).set({ lastOpenedAt: sql`now()` }).where(eq(boards.id, id));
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
    // Use the DB clock (sql`now()`) so create and rename stamp updated_at from the same source
    // (review minor #1). Ordering uses created_at, so this bump never reorders the MRU list.
    .set({ name, updatedAt: sql`now()` })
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
