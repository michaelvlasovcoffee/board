"use client";

import Link from "next/link";
import { useEffect } from "react";

// T3.2 review fix — a route-scoped React error boundary for the board page (Next.js App Router
// error.tsx contract: a Client Component receiving { error, reset }). It is defense-in-depth for the
// canvas: <BoardCanvas> already handles the sync store's `error` status with its own banner (it never
// hands an error store to <Tldraw>, which would `throw store.error` during render), but ANY unexpected
// render throw inside this segment — a fatal sync error slipping through, a tldraw render fault — would
// otherwise blow up the whole route (dev overlay / blank production error page). This boundary catches
// it and degrades to a recoverable view with a retry, so a fatal disconnect surfaces a status instead
// of crashing the board (AC-3.4 spirit), and the route stays resilient.

export default function BoardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}): React.ReactElement {
  // Report the boundary-caught error once (Next.js's recommended error.tsx pattern). Without this the
  // failure would be silently swallowed by the recovery view, leaving no signal for diagnosis.
  useEffect(() => {
    console.error("Board route error boundary caught:", error);
  }, [error]);

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col items-center justify-center gap-6 p-8 text-center">
      <h1 className="font-bold text-3xl tracking-tight">Something went wrong on this board</h1>
      <p className="max-w-prose text-foreground/70">
        We hit an unexpected error while loading or syncing this board. You can try again, or head
        back to your boards.
      </p>
      <div className="flex flex-wrap items-center justify-center gap-3">
        <button
          type="button"
          onClick={() => reset()}
          className="rounded-full bg-foreground px-6 py-3 font-medium text-background transition-opacity hover:opacity-90"
        >
          Try again
        </button>
        <Link
          href="/boards"
          className="rounded-full border border-foreground/15 px-6 py-3 font-medium transition-opacity hover:opacity-90"
        >
          Back to your boards
        </Link>
      </div>
    </main>
  );
}
