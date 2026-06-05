"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

// T1.3 — the ONLY interactive piece of /boards (AC-1.1). A 'use client' button that POSTs to the
// existing /api/boards endpoint (empty body → 'Untitled board' default), reads the 201 board, and
// client-navigates to /board/{id}. It MUST talk to the server only over fetch — never import
// lib/db or the service — to keep the server-only/DB boundary intact (NFR-4, CONVENTIONS §4).
//
// Creation is a POST (not a navigation/GET): the API only mutates on POST, giving baseline
// same-origin CSRF safety for the MVP.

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
