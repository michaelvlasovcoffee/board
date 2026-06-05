import { NextResponse } from "next/server";
import { createBoardBodySchema } from "@/lib/boards/schema";
import { createBoard, listBoards } from "@/lib/boards/service";
import { db } from "@/lib/db";

// T1.2 — Boards API collection route. Thin adapter (ARCHITECTURE §2: metadata path): parse the
// Request, Zod-validate, call the db-injectable service, shape the JSON Response + status code.
// Mutations are POST (not GET) so same-origin/Content-Type gives baseline CSRF safety for the MVP
// (full CSRF hardening is Phase 5 / NFR-4).

// Always run dynamically: this route reads/writes the database per request, never prerendered.
export const dynamic = "force-dynamic";

async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    // No body / invalid JSON -> treat as an empty object (POST allows an empty body).
    return {};
  }
}

// POST /api/boards — create a board with an unguessable nanoid(21) id (AC-1.1). Returns 201.
export async function POST(request: Request): Promise<NextResponse> {
  const parsed = createBoardBodySchema.safeParse(await parseJsonBody(request));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid request body", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const board = await createBoard(db, parsed.data);
  return NextResponse.json(board, { status: 201 });
}

// GET /api/boards — list boards most-recently-opened first (AC-1.2). Returns 200.
export async function GET(): Promise<NextResponse> {
  const list = await listBoards(db);
  return NextResponse.json(list, { status: 200 });
}
