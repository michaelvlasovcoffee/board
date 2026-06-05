import Link from "next/link";

// T1.5 — the route-scoped 'board not found' view (AC-1.5). Rendered by Next's not-found boundary
// whenever app/board/[id]/page.tsx calls notFound() — for a malformed id OR a well-formed-but-
// unknown id — and served with HTTP 404. Scoping it to this route segment (rather than a global
// app/not-found.tsx) gives the board route tailored copy + a keyboard-accessible link back to the
// board list (NFR-7), independent of any future app-wide 404.

export default function BoardNotFound(): React.ReactElement {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col items-center justify-center gap-6 p-8 text-center">
      <h1 className="text-3xl font-bold tracking-tight">Board not found</h1>
      <p className="max-w-prose text-foreground/70">
        This board does not exist, or its link is no longer valid. It may have been deleted, or the
        address may be mistyped.
      </p>
      <Link
        href="/boards"
        className="rounded-full bg-foreground px-6 py-3 font-medium text-background transition-opacity hover:opacity-90"
      >
        Back to your boards
      </Link>
    </main>
  );
}
