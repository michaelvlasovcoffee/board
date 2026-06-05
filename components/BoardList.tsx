import Link from "next/link";
import { formatLastOpened } from "@/lib/boards/format";
import type { Board } from "@/lib/db/schema";

// T1.3 — presentational board list (AC-1.2). Pure: it receives an already-MRU-ordered Board[] and
// renders each as a link to /board/{id} showing the name + last-opened label, or an empty state for
// []. No DB, no 'use client' — it is server-safe (rendered by the app/boards Server Component) and
// directly unit-testable in `verify` (tests/boards/list-view.test.tsx).

type BoardListProps = {
  boards: Board[];
  // Injectable reference time so last-opened labels are deterministic under test; the Server
  // Component passes the request time.
  now?: Date;
};

export function BoardList({ boards, now }: BoardListProps) {
  if (boards.length === 0) {
    return (
      <p className="text-foreground/60" data-testid="boards-empty">
        No boards yet. Create your first one to start drawing.
      </p>
    );
  }

  return (
    <ul className="flex flex-col gap-2">
      {boards.map((board) => (
        <li key={board.id}>
          <Link
            href={`/board/${board.id}`}
            className="flex flex-col gap-1 rounded-lg border border-foreground/10 px-4 py-3 transition-colors hover:bg-foreground/5"
          >
            <span className="font-medium">{board.name}</span>
            <span className="text-sm text-foreground/60">
              {formatLastOpened(board.lastOpenedAt, now)}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
