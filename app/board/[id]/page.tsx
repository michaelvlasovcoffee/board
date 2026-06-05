import { notFound } from "next/navigation";
import { RegisterKnownBoard } from "@/components/RegisterKnownBoard";
import { boardIdSchema } from "@/lib/boards/schema";
import { getBoard, touchBoardOpened } from "@/lib/boards/service";
import { db } from "@/lib/db";

// T1.5 — the board route's existence-check + 404 path (AC-1.5) AND the open flow (ARCHITECTURE
// §5.1 step 1). An async Server Component that loads board metadata via Drizzle and, when the board
// is missing, calls notFound() — Next renders the route-scoped not-found.tsx 'board not found' view
// with HTTP 404 rather than crashing. SERVER-ONLY (imports lib/db); never a Client Component.
//
// SCOPE: T2.1 replaces the placeholder body with the 'use client' <BoardCanvas>, keeping this
// existence guard AND the last_opened_at update that makes the /boards list truly MRU (AC-1.2).

// Per-request DB read: never prerender/cache (mirrors app/boards/page.tsx and the API routes).
export const dynamic = "force-dynamic";

// Next.js 16 App Router: dynamic route params are async.
type BoardPageProps = { params: Promise<{ id: string }> };

export default async function BoardPage({ params }: BoardPageProps): Promise<React.ReactElement> {
  const { id } = await params;

  // Both a malformed id (fails boardIdSchema) and a well-formed-but-unknown id resolve to the SAME
  // 'board not found' view — a human visiting a bad URL should see the not-found page, not the
  // API's raw 400. Short-circuit malformed ids before any DB query (cheap), mirroring the API route
  // (app/api/boards/[id]/route.ts) which rejects malformed ids before querying.
  const parsed = boardIdSchema.safeParse(id);
  if (!parsed.success) {
    notFound();
  }

  const board = await getBoard(db, parsed.data);
  if (!board) {
    notFound();
  }

  // Open flow (ARCHITECTURE §5.1 step 1): stamp last_opened_at NOW so this board floats to the top
  // of the opener's /boards list and its row shows a real "Opened …" time (AC-1.2 "most-recently-
  // opened first ... with last-opened time"). Server-side write on the metadata path.
  await touchBoardOpened(db, board.id);

  // T2.1: replace this placeholder with the 'use client' <BoardCanvas board={board} />.
  // <RegisterKnownBoard> records this id in the visitor's known-boards list (AC-1.2, ADR-0008) so an
  // opened (e.g. shared-link) board shows up in their /boards afterwards.
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 p-8">
      <RegisterKnownBoard id={board.id} />
      <h1 className="text-3xl font-bold tracking-tight">{board.name}</h1>
      <p className="text-foreground/60">The canvas for this board arrives in Phase 2.</p>
    </main>
  );
}
