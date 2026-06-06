import { NextResponse } from "next/server";
import { boardIdSchema, createBoardBodySchema } from "@/lib/boards/schema";
import { createBoard, listBoardsByIds } from "@/lib/boards/service";
import { db } from "@/lib/db";

// T1.2 — Boards API collection route. Thin adapter (ARCHITECTURE §2: metadata path): parse the
// Request, Zod-validate, call the db-injectable service, shape the JSON Response + status code.
//
// Security note (NFR-4 "API routes are CSRF-safe", RESOLVED in the T6.2 cumulative review — ADR-0020):
// the app has NO ambient credentials — no auth, no cookies, no sessions (capability-URL model,
// ARCHITECTURE §6). Classic CSRF rides a victim's ambient credentials a browser auto-attaches
// cross-site; with none to ride, these mutating routes are CSRF-safe BY CONSTRUCTION — a forged
// cross-site request carries nothing it couldn't already send, and the real secret is the unguessable
// board id (NFR-4), which travels only in the URL the holder controls, never in an ambient cookie
// (which is why GET below is SCOPED to ids the caller already holds rather than dumping the table). An
// explicit Origin/same-site gate is deliberately NOT added: it would buy nothing (no credential to
// abuse) while breaking the app's own same-origin fetches. The posture is locked by executable tests
// (tests/boards/api.route.test.ts — no Set-Cookie + outcome independent of a forged request Cookie the
// handler can actually observe; confirmed RED-able by injecting a cookie-riding branch); see ADR-0020
// for the full reasoning and the trade-off vs the WS handshake's Origin allowlist (T5.1/ADR-0017).

// Always run dynamically: this route reads/writes the database per request, never prerendered.
export const dynamic = "force-dynamic";

// Upper bound on ids per list request — bounds the query + URL size (NFR-4). Generous for the MVP.
const MAX_LIST_IDS = 200;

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

// GET /api/boards?ids=a,b,c — list metadata for the caller's KNOWN boards, most-recently-opened
// first (AC-1.2). SCOPED by design: with no `ids` (or only unknown/malformed ones) it returns `[]`,
// never the whole table — a global list would leak every capability-URL id (ADR-0008). Malformed ids
// are dropped; the set is deduped and capped (NFR-4). Returns 200.
export async function GET(request: Request): Promise<NextResponse> {
  const raw = new URL(request.url).searchParams.get("ids");
  const requested = raw ? raw.split(",") : [];

  const valid: string[] = [];
  const seen = new Set<string>();
  for (const candidate of requested) {
    const result = boardIdSchema.safeParse(candidate.trim());
    if (result.success && !seen.has(result.data)) {
      seen.add(result.data);
      valid.push(result.data);
    }
    if (valid.length >= MAX_LIST_IDS) {
      break;
    }
  }

  const list = await listBoardsByIds(db, valid);
  return NextResponse.json(list, { status: 200 });
}
