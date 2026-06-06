"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { buildShareUrl } from "@/lib/boards/share";
import type { Board } from "@/lib/db/schema";

// T5.4 — the board page header (NFR-7 accessibility + AC-1.3 rename + AC-6.2 share link). Replaces the
// inline <h1> the board page rendered: a 'use client' chrome component that owns the board name and its
// two affordances:
//
//   • RENAME (AC-1.3, NFR-7): a "Rename" button opens a keyboard-accessible MODAL dialog
//     (role="dialog", aria-modal, labelled by its title, Escape closes it). Focus is moved into the
//     name input on open, TRAPPED inside the dialog while it's open (Tab/Shift+Tab wrap at the edges),
//     and RESTORED to the "Rename" trigger on close (Escape/Cancel/save) — the full WCAG 2.4.3 / NFR-7
//     keyboard contract for a modal. Submitting PATCHes /api/boards/{id}; on success the name shown in
//     the heading updates immediately AND the board-list reflection is covered by the existing /boards
//     flow. It talks to the server ONLY over fetch — never imports lib/db — keeping the server-only
//     boundary intact (CONVENTIONS §4).
//
//   • COPY LINK (AC-6.2, NFR-7): a "Copy link" button writes the board's share URL
//     (buildShareUrl(window.location.origin, id) — the unguessable id is the only credential) to the
//     clipboard and announces success in a polite live region so screen-reader + sighted users both
//     get confirmation.
//
// The board NAME is kept in local state seeded from the server prop so a rename reflects instantly
// without a round-trip reload (AC-1.3 "reflect it in the board header").

type BoardHeaderProps = {
  /** The board id (also the sync room id); used for the PATCH endpoint and the share URL. */
  boardId: string;
  /** The board's current name (server-rendered seed). */
  name: string;
};

export function BoardHeader({ boardId, name: initialName }: BoardHeaderProps): React.ReactElement {
  const [name, setName] = useState(initialName);
  const [renaming, setRenaming] = useState(false);
  const [copied, setCopied] = useState(false);
  // The "Rename" trigger; the dialog restores focus here on close so a keyboard user returns to where
  // they opened it from (WCAG 2.4.3 / NFR-7) instead of being dumped at document start.
  const renameTriggerRef = useRef<HTMLButtonElement>(null);

  const openRename = useCallback(() => setRenaming(true), []);
  const closeRename = useCallback(() => setRenaming(false), []);

  const onRenamed = useCallback((next: string) => {
    setName(next);
    setRenaming(false);
  }, []);

  const copyLink = useCallback(async () => {
    try {
      const url = buildShareUrl(window.location.origin, boardId);
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      // Clipboard can be unavailable (permissions / insecure context). Surface nothing destructive;
      // the share link is still in the address bar. Leave `copied` false (no false confirmation).
    }
  }, [boardId]);

  // Auto-clear the "Copied" confirmation after a short delay so the live region doesn't keep stale text.
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <header className="flex shrink-0 items-center gap-4 border-foreground/10 border-b px-4 py-3">
      <h1 className="min-w-0 flex-1 truncate font-semibold text-xl tracking-tight">{name}</h1>
      <div className="flex shrink-0 items-center gap-2">
        <button
          ref={renameTriggerRef}
          type="button"
          onClick={openRename}
          className="rounded-full border border-foreground/15 px-4 py-1.5 font-medium text-sm transition-colors hover:bg-foreground/5"
        >
          Rename
        </button>
        <button
          type="button"
          onClick={copyLink}
          className="rounded-full bg-foreground px-4 py-1.5 font-medium text-background text-sm transition-opacity hover:opacity-90"
        >
          Copy link
        </button>
      </div>
      {/* Polite live region: announces the copy result to assistive tech without stealing focus.
          Always mounted (only its text changes) so the announcement is reliably picked up. */}
      {/* <output> has an implicit role="status" — the polite live region used to announce the copy. */}
      <output aria-live="polite" className="sr-only">
        {copied ? "Board link copied to clipboard" : ""}
      </output>
      {renaming ? (
        <RenameDialog
          boardId={boardId}
          currentName={name}
          onClose={closeRename}
          onRenamed={onRenamed}
          restoreFocusRef={renameTriggerRef}
        />
      ) : null}
    </header>
  );
}

type RenameDialogProps = {
  boardId: string;
  currentName: string;
  onClose: () => void;
  onRenamed: (name: string) => void;
  /** The control that opened the dialog; focus returns here on close (NFR-7 / WCAG 2.4.3). */
  restoreFocusRef: React.RefObject<HTMLElement | null>;
};

// The CSS selector for elements that can hold keyboard focus inside the dialog. Kept narrow to the
// controls the dialog actually renders (input + buttons); :not([disabled]) excludes the Save/Cancel
// buttons while a rename is in flight so the trap never parks focus on an inert control.
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

function RenameDialog({
  boardId,
  currentName,
  onClose,
  onRenamed,
  restoreFocusRef,
}: RenameDialogProps): React.ReactElement {
  const [value, setValue] = useState(currentName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  // Move focus into the dialog (the name input) on open so a keyboard user can type immediately and
  // the focus context is the dialog, not the page behind it (NFR-7). On unmount, restore focus to the
  // control that opened the dialog (the "Rename" trigger), so closing via Escape/Cancel/save returns a
  // keyboard user to where they were instead of dumping them at document start (WCAG 2.4.3 / NFR-7).
  // The trigger is captured via a ref from the parent (not document.activeElement) so restoration is
  // deterministic regardless of what held focus when the dialog opened.
  useEffect(() => {
    const trigger = restoreFocusRef.current;
    inputRef.current?.focus();
    inputRef.current?.select();
    return () => trigger?.focus();
  }, [restoreFocusRef]);

  // Keyboard contract for the modal (NFR-7): Escape closes it, and Tab/Shift+Tab are TRAPPED inside the
  // dialog — wrapping at the edges — so focus can never reach the controls or canvas behind the modal
  // (aria-modal="true" promises assistive tech the rest of the page is inert; this enforces it for
  // keyboard users too). A document-level listener works regardless of which element holds focus.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        onClose();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const dialog = dialogRef.current;
      if (!dialog) {
        return;
      }
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusable.length === 0) {
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        // Shift+Tab off the first element (or focus outside the dialog) wraps to the last.
        if (active === first || !(active instanceof HTMLElement) || !dialog.contains(active)) {
          event.preventDefault();
          last?.focus();
        }
      } else {
        // Tab off the last element (or focus outside the dialog) wraps to the first.
        if (active === last || !(active instanceof HTMLElement) || !dialog.contains(active)) {
          event.preventDefault();
          first?.focus();
        }
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const trimmed = value.trim();
    // No-op edits (empty or unchanged) just close — never an empty/duplicate PATCH.
    if (trimmed.length === 0 || trimmed === currentName) {
      onClose();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/boards/${boardId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: trimmed }),
      });
      if (!res.ok) {
        throw new Error(`rename failed (${res.status})`);
      }
      const updated = (await res.json()) as Board;
      onRenamed(updated.name);
    } catch {
      setError("Could not rename this board. Please try again.");
      setBusy(false);
    }
  }

  return (
    // A full-screen backdrop behind the dialog. It is purely presentational (Escape closes the dialog
    // via a document keydown listener; a Cancel button closes it by pointer) — it carries NO click
    // handler, so it stays a non-interactive static element and needs no role/tabIndex.
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-sm rounded-xl border border-foreground/10 bg-background p-6 shadow-xl"
      >
        <h2 id={titleId} className="font-semibold text-lg">
          Rename board
        </h2>
        <form onSubmit={submit} className="mt-4 flex flex-col gap-4">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">Board name</span>
            <input
              ref={inputRef}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              disabled={busy}
              maxLength={200}
              className="rounded-lg border border-foreground/20 bg-transparent px-3 py-2"
            />
          </label>
          {error ? (
            <p className="text-red-600 text-sm" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="rounded-full px-4 py-2 font-medium text-foreground/70 text-sm hover:text-foreground"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-full bg-foreground px-5 py-2 font-medium text-background text-sm transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
