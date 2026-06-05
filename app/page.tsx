import Link from "next/link";

// Phase 0 landing page. The real entry point is the board list (/boards), built in Phase 1.
export default function Home() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-6 p-8 text-center">
      <h1 className="text-5xl font-bold tracking-tight">Board</h1>
      <p className="max-w-prose text-lg text-foreground/70">
        A collaborative, real-time whiteboard. Open a board, share the link, and draw together.
      </p>
      <Link
        href="/boards"
        className="rounded-full bg-foreground px-6 py-3 font-medium text-background transition-opacity hover:opacity-90"
      >
        Go to your boards
      </Link>
    </main>
  );
}
