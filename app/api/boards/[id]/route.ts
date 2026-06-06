import { NextResponse } from "next/server";
import { boardIdSchema, renameBoardBodySchema } from "@/lib/boards/schema";
import { deleteBoard, renameBoard } from "@/lib/boards/service";
import { db } from "@/lib/db";

// T1.2 — Boards API item route. Thin adapter over the db-injectable service. Validates the [id]
// param (malformed -> 400) and the body, maps a missing row to 404, and returns the right status
// for each verb (PATCH -> 200 updated board, DELETE -> 204). ARCHITECTURE §2 metadata path.
// (No GET handler here, so no `dynamic`/caching directive is needed — PATCH/DELETE are never cached.)
//
// CSRF (NFR-4, resolved T6.2 / ADR-0020): these MUTATING routes are CSRF-safe BY CONSTRUCTION — the
// app has no ambient credentials (no cookies/sessions, capability-URL model), so there is nothing for
// a forged cross-site PATCH/DELETE to ride. No Origin gate is added (it would break same-origin
// fetches for no gain). The posture is locked by tests/boards/api.route.test.ts; see ADR-0020 and the
// collection route (app/api/boards/route.ts) for the full reasoning.

// Next.js 16 App Router: dynamic route params are async.
type RouteContext = { params: Promise<{ id: string }> };

async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

// PATCH /api/boards/[id] — rename a board (AC-1.3). 400 malformed id/body · 404 unknown · 200 ok.
export async function PATCH(request: Request, context: RouteContext): Promise<NextResponse> {
  const { id } = await context.params;
  const idResult = boardIdSchema.safeParse(id);
  if (!idResult.success) {
    return NextResponse.json({ error: "invalid board id" }, { status: 400 });
  }

  const body = renameBoardBodySchema.safeParse(await parseJsonBody(request));
  if (!body.success) {
    return NextResponse.json(
      { error: "invalid request body", issues: body.error.issues },
      { status: 400 },
    );
  }

  const updated = await renameBoard(db, idResult.data, body.data.name);
  if (!updated) {
    return NextResponse.json({ error: "board not found" }, { status: 404 });
  }
  return NextResponse.json(updated, { status: 200 });
}

// DELETE /api/boards/[id] — delete a board + cascade its snapshot (AC-1.4). 400 · 404 · 204.
export async function DELETE(_request: Request, context: RouteContext): Promise<NextResponse> {
  const { id } = await context.params;
  const idResult = boardIdSchema.safeParse(id);
  if (!idResult.success) {
    return NextResponse.json({ error: "invalid board id" }, { status: 400 });
  }

  const deleted = await deleteBoard(db, idResult.data);
  if (!deleted) {
    return NextResponse.json({ error: "board not found" }, { status: 404 });
  }
  return new NextResponse(null, { status: 204 });
}
