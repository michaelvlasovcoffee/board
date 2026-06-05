import { nanoid } from "nanoid";
import { z } from "zod";

// T1.2 — Boards API request validators + id minting. Pure (no DB), so it is fully covered by the
// `npm run verify` unit lane (CONVENTIONS §2: validate all external input with Zod).

// Board ids are the only credential to a board (capability-URL model, AC-6.2) so they must be
// unguessable. nanoid() defaults to 21 chars (NFR-4: >=21). Centralised here so the length is
// asserted in exactly one place and a future nanoid(customLength) regression below 21 fails fast.
const BOARD_ID_LENGTH = 21;

export function newBoardId(): string {
  return nanoid(BOARD_ID_LENGTH);
}

// Upper bound on board names — generous for the MVP, but bounded so a hostile/oversized payload
// is rejected at the edge (NFR-4) rather than landing in the DB.
const MAX_NAME_LENGTH = 200;

// A trimmed, non-empty, bounded board name.
const boardNameSchema = z
  .string()
  .trim()
  .min(1, "name must not be empty")
  .max(MAX_NAME_LENGTH, `name must be at most ${MAX_NAME_LENGTH} characters`);

// POST body: name is optional (the DB default 'Untitled board' applies when omitted, AC-1.1).
export const createBoardBodySchema = z.object({
  name: boardNameSchema.optional(),
});
export type CreateBoardBody = z.infer<typeof createBoardBodySchema>;

// PATCH body: a rename requires a valid name (AC-1.3).
export const renameBoardBodySchema = z.object({
  name: boardNameSchema,
});
export type RenameBoardBody = z.infer<typeof renameBoardBodySchema>;

// [id] route param: reject malformed ids cheaply (wrong length / non-url-safe alphabet) before
// any query, keeping PATCH/DELETE behaviour predictable (unknown-but-valid -> 404, malformed -> 400).
export const boardIdSchema = z
  .string()
  .length(BOARD_ID_LENGTH, `board id must be ${BOARD_ID_LENGTH} characters`)
  .regex(/^[A-Za-z0-9_-]+$/, "board id contains invalid characters");
