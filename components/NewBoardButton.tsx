"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { addKnownBoardId } from "@/lib/boards/known";

// T1.3 — the "New board" action (AC-1.1). A 'use client' button that POSTs to the /api/boards
// endpoint (empty body → 'Untitled board' default), reads the 201 board, RECORDS it as a known board
// for this browser (so it appears in the scoped /boards list — AC-1.2, ADR-0008), and
// client-navigates to /board/{id}. It MUST talk to the server only over fetch — never import lib/db
// or the service — to keep the server-only/DB boundary intact (NFR-4, CONVENTIONS §4).
//
// Creation is a POST (not a navigation/GET): the API only mutates on POST.

type CreatedBoard = { id: string };

export function NewBoardButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function createBoard() {
    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/boards", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        throw new Error(`create failed (${res.status})`);
      }
      const board = (await res.json()) as CreatedBoard;
      // Record the board as known to THIS browser before navigating, so it shows in the scoped
      // /boards list on return (capability-URL model: the client tracks its own boards, ADR-0008).
      addKnownBoardId(board.id);
      router.push(`/board/${board.id}`);
    } catch {
      setError("Could not create a board. Please try again.");
      setPending(false);
    }
    // On success we navigate away, so we intentionally leave `pending` true to keep the button
    // disabled during the transition.
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <button
        type="button"
        onClick={createBoard}
        disabled={pending}
        className="rounded-full bg-foreground px-5 py-2.5 font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        {pending ? "Creating…" : "New board"}
      </button>
      {error ? (
        <p className="text-sm text-red-600" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
