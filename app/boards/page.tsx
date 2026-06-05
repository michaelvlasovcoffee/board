import { BoardList } from "@/components/BoardList";
import { NewBoardButton } from "@/components/NewBoardButton";
import { listBoards } from "@/lib/boards/service";
import { db } from "@/lib/db";

// T1.3 — /boards, the app's real entry point (AC-1.2). An async Server Component on the metadata
// READ path: it reads board metadata directly via Drizzle (listBoards(db)) — NOT fetch('/api/boards')
// — to avoid an internal HTTP round-trip and keep the work server-only (ARCHITECTURE §2/§3.1).
// SERVER-ONLY: this imports lib/db; it must never become a Client Component. The only interactive
// piece is the 'use client' <NewBoardButton/>, which reaches the server solely over the API.

// Per-request DB read: never prerender/cache (mirrors the API routes).
export const dynamic = "force-dynamic";

export default async function BoardsPage() {
  const boards = await listBoards(db);
  // Single reference time so every row's relative last-opened label is computed consistently.
  const now = new Date();

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-8 p-8">
      <header className="flex items-center justify-between gap-4">
        <h1 className="text-3xl font-bold tracking-tight">Your boards</h1>
        <NewBoardButton />
      </header>
      <BoardList boards={boards} now={now} />
    </main>
  );
}
