"use client";

import Link from "next/link";
import { useState } from "react";
import { formatLastOpened } from "@/lib/boards/format";
import type { Board } from "@/lib/db/schema";

// T1.3 — board list view (AC-1.2). Receives an already-MRU-ordered Board[] and renders each as a
// link to /board/{id} (name + last-opened label), or an empty state for []. When `onRename`/`onDelete`
// are supplied (by the client BoardsView) each row also gets inline Rename + Delete controls
// (AC-1.3/AC-1.4 board-list reflection). Without handlers it is a pure, presentational list — that
// path is unit-tested in `verify` (tests/boards/list-view.test.tsx); the interactive flow is
// Playwright-tested (CONVENTIONS §5).

type RowHandlers = {
  onRename?: (id: string, name: string) => void | Promise<void>;
  onDelete?: (id: string) => void | Promise<void>;
};

type BoardListProps = RowHandlers & {
  boards: Board[];
  // Injectable reference time so last-opened labels are deterministic under test.
  now?: Date;
};

export function BoardList({ boards, now, onRename, onDelete }: BoardListProps) {
  if (boards.length === 0) {
    return (
      <p className="text-foreground/60" data-testid="boards-empty">
        No boards yet. Create your first one to start drawing.
      </p>
    );
  }

  return (
    // A labelled navigation landmark (NFR-7): assistive tech can jump to "Your boards" and the rows
    // are keyboard-reachable links/buttons within it.
    <nav aria-label="Your boards">
      <ul className="flex flex-col gap-2">
        {boards.map((board) => (
          <li key={board.id}>
            <BoardRow board={board} now={now} onRename={onRename} onDelete={onDelete} />
          </li>
        ))}
      </ul>
    </nav>
  );
}

function BoardRow({ board, now, onRename, onDelete }: RowHandlers & { board: Board; now?: Date }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(board.name);
  const [busy, setBusy] = useState(false);

  async function submitRename(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!onRename || trimmed.length === 0 || trimmed === board.name) {
      setEditing(false);
      setName(board.name);
      return;
    }
    setBusy(true);
    await onRename(board.id, trimmed);
    setBusy(false);
    setEditing(false);
  }

  if (editing) {
    return (
      <form
        onSubmit={submitRename}
        className="flex items-center gap-2 rounded-lg border border-foreground/10 px-4 py-3"
      >
        <input
          aria-label="Board name"
          data-testid="rename-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={busy}
          className="flex-1 rounded border border-foreground/20 bg-transparent px-2 py-1"
        />
        <button
          type="submit"
          disabled={busy}
          data-testid="rename-save"
          className="text-sm font-medium"
        >
          Save
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setEditing(false);
            setName(board.name);
          }}
          className="text-sm text-foreground/60"
        >
          Cancel
        </button>
      </form>
    );
  }

  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-foreground/10 px-4 py-3 transition-colors hover:bg-foreground/5">
      <Link href={`/board/${board.id}`} className="flex flex-1 flex-col gap-1">
        <span className="font-medium">{board.name}</span>
        <span className="text-sm text-foreground/60">
          {formatLastOpened(board.lastOpenedAt, now)}
        </span>
      </Link>
      {onRename || onDelete ? (
        <div className="flex shrink-0 items-center gap-2">
          {onRename ? (
            <button
              type="button"
              data-testid="rename-button"
              // Name the board in the accessible name (NFR-7) so a screen-reader user knows WHICH
              // board this control acts on; the visible label stays the concise "Rename".
              aria-label={`Rename ${board.name}`}
              onClick={() => {
                // Reset the field to the current name each time the editor opens, so a previous
                // failed/abandoned edit doesn't leave a stale value in the input.
                setName(board.name);
                setEditing(true);
              }}
              className="text-sm text-foreground/70 hover:text-foreground"
            >
              Rename
            </button>
          ) : null}
          {onDelete ? (
            <DeleteControl boardName={board.name} onConfirm={() => onDelete(board.id)} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function DeleteControl({
  boardName,
  onConfirm,
}: {
  boardName: string;
  onConfirm: () => void | Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!confirming) {
    return (
      <button
        type="button"
        data-testid="delete-button"
        // Name the board so assistive tech announces which board's delete this is (NFR-7).
        aria-label={`Delete ${boardName}`}
        onClick={() => setConfirming(true)}
        className="text-sm text-red-600 hover:text-red-700"
      >
        Delete
      </button>
    );
  }

  return (
    <span className="flex items-center gap-2 text-sm">
      <span className="text-foreground/70">Delete?</span>
      <button
        type="button"
        data-testid="delete-confirm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await onConfirm();
          } finally {
            // Always clear busy. On success the row unmounts (harmless); on failure this keeps the
            // Yes/No buttons usable so the user can retry or cancel instead of deadlocking.
            setBusy(false);
          }
        }}
        className="font-medium text-red-600 hover:text-red-700"
      >
        Yes
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => setConfirming(false)}
        className="text-foreground/60"
      >
        No
      </button>
    </span>
  );
}
