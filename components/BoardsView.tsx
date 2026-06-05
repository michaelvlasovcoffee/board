"use client";

import { useCallback, useEffect, useState } from "react";
import { BoardList } from "@/components/BoardList";
import { NewBoardButton } from "@/components/NewBoardButton";
import { getKnownBoardIds, removeKnownBoardId } from "@/lib/boards/known";
import type { Board } from "@/lib/db/schema";

// T1.3 — /boards, scoped to THIS browser's known boards (AC-1.2, ADR-0008). With the capability-URL
// model (no users table) the list must be client-scoped, so the data is fetched CLIENT-side from
// GET /api/boards?ids=<known ids> rather than read globally on the server — a global list would leak
// every board's capability id. Owns the create / rename / delete interactions; the server-only/DB
// boundary stays intact (this only talks to the API over fetch).

export function BoardsView() {
  // null = still loading (we don't know the known ids until we're on the client).
  const [boards, setBoards] = useState<Board[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const ids = getKnownBoardIds();
    if (ids.length === 0) {
      setBoards([]);
      return;
    }
    try {
      const res = await fetch(`/api/boards?ids=${encodeURIComponent(ids.join(","))}`);
      if (!res.ok) {
        throw new Error(`list failed (${res.status})`);
      }
      setBoards((await res.json()) as Board[]);
    } catch {
      setError("Could not load your boards. Please refresh.");
      setBoards([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRename = useCallback(async (id: string, name: string) => {
    const res = await fetch(`/api/boards/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) {
      setError("Could not rename that board.");
      return;
    }
    const updated = (await res.json()) as Board;
    setBoards((prev) => (prev ? prev.map((b) => (b.id === id ? updated : b)) : prev));
  }, []);

  const handleDelete = useCallback(async (id: string) => {
    const res = await fetch(`/api/boards/${id}`, { method: "DELETE" });
    // 204 (deleted) or 404 (already gone) both mean "not mine anymore": forget it + drop the row.
    if (res.ok || res.status === 404) {
      removeKnownBoardId(id);
      setBoards((prev) => (prev ? prev.filter((b) => b.id !== id) : prev));
      return;
    }
    setError("Could not delete that board.");
  }, []);

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-8 p-8">
      <header className="flex items-center justify-between gap-4">
        <h1 className="text-3xl font-bold tracking-tight">Your boards</h1>
        <NewBoardButton />
      </header>
      {error ? (
        <p className="text-sm text-red-600" role="alert">
          {error}
        </p>
      ) : null}
      {boards === null ? (
        <p className="text-foreground/60" data-testid="boards-loading">
          Loading your boards…
        </p>
      ) : (
        <BoardList boards={boards} onRename={handleRename} onDelete={handleDelete} />
      )}
    </main>
  );
}
