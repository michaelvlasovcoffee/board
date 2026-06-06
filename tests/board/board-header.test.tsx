import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardHeader } from "@/components/BoardHeader";

// T5.4 — the board page header (NFR-7 a11y + AC-1.3 rename + AC-6.2 share link). A 'use client'
// component (no async RSC), directly renderable in the fast `verify` lane. We lock:
//   - the board name renders as the page <h1>;
//   - a keyboard-accessible rename DIALOG (role=dialog, aria-modal, labelled, Escape closes,
//     focus lands in the input) that PATCHes and reflects the new name (AC-1.3, NFR-7);
//   - a "Copy link" control that copies the share URL and announces success (AC-6.2, NFR-7).
//
// fetch + clipboard are mocked (this is the component contract; the live flow is the Playwright gate).

const ID = "abcdefghijklmnopqrstu";

function renderHeader(name = "Strategy") {
  return render(<BoardHeader boardId={ID} name={name} />);
}

describe("BoardHeader", () => {
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    writeText = vi.fn().mockResolvedValue(undefined);
    // jsdom/happy-dom has no clipboard by default; provide a spy-able one.
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
      writable: true,
    });
    // A deterministic origin for the share URL assertion.
    Object.defineProperty(window, "location", {
      value: new URL("https://board.example/board/abc"),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the board name as the page heading", () => {
    renderHeader("Strategy");
    expect(screen.getByRole("heading", { level: 1, name: "Strategy" })).toBeInTheDocument();
  });

  it("opens an accessible rename dialog with the name pre-filled and focused (NFR-7)", () => {
    renderHeader("Strategy");
    fireEvent.click(screen.getByRole("button", { name: /rename/i }));

    const dialog = screen.getByRole("dialog");
    // aria-modal + an accessible name (labelled) are the keyboard/screen-reader contract for a dialog.
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName();

    const input = within(dialog).getByRole("textbox", { name: /board name/i });
    expect(input).toHaveValue("Strategy");
    // Focus is moved into the dialog so keyboard users can type immediately.
    expect(input).toHaveFocus();
  });

  it("closes the rename dialog on Escape without renaming (NFR-7 keyboard)", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    renderHeader("Strategy");
    fireEvent.click(screen.getByRole("button", { name: /rename/i }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("traps Tab focus inside the dialog so focus never leaves the modal (NFR-7)", () => {
    renderHeader("Strategy");
    fireEvent.click(screen.getByRole("button", { name: /rename/i }));

    const dialog = screen.getByRole("dialog");
    const input = within(dialog).getByRole("textbox", { name: /board name/i });
    const cancel = within(dialog).getByRole("button", { name: /cancel/i });
    const save = within(dialog).getByRole("button", { name: /save/i });

    // Tab off the LAST focusable element (Save) wraps to the FIRST (the input) — focus stays inside.
    save.focus();
    expect(save).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(input).toHaveFocus();

    // Shift+Tab off the FIRST focusable element (the input) wraps to the LAST (Save).
    input.focus();
    expect(input).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(save).toHaveFocus();

    // Sanity: a non-edge element exists (Cancel) so the wrap is genuine, not a single-element shortcut.
    expect(cancel).toBeInTheDocument();
  });

  it("restores focus to the Rename trigger when the dialog closes via Escape (NFR-7)", () => {
    renderHeader("Strategy");
    const trigger = screen.getByRole("button", { name: /rename/i });
    fireEvent.click(trigger);

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("restores focus to the Rename trigger when the dialog closes via Cancel (NFR-7)", () => {
    renderHeader("Strategy");
    const trigger = screen.getByRole("button", { name: /rename/i });
    fireEvent.click(trigger);

    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("restores focus to the Rename trigger after a successful rename (NFR-7)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: ID, name: "Renamed" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    renderHeader("Strategy");
    const trigger = screen.getByRole("button", { name: /rename/i });
    fireEvent.click(trigger);

    const input = screen.getByRole("textbox", { name: /board name/i });
    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("PATCHes the new name and reflects it in the heading (AC-1.3)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: ID, name: "Renamed" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    renderHeader("Strategy");

    fireEvent.click(screen.getByRole("button", { name: /rename/i }));
    const input = screen.getByRole("textbox", { name: /board name/i });
    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    // It PATCHes the right endpoint with the new name.
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/boards/${ID}`);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ name: "Renamed" });

    // The heading reflects the new name and the dialog closes.
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "Renamed" })).toBeInTheDocument(),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("copies the share link to the clipboard and announces success (AC-6.2)", async () => {
    renderHeader("Strategy");

    fireEvent.click(screen.getByRole("button", { name: /copy link/i }));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(`https://board.example/board/${ID}`),
    );
    // A polite live region confirms the copy for screen-reader + sighted users (NFR-7).
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/copied/i));
  });

  it("does NOT announce success when the clipboard write fails (no false confirmation)", async () => {
    // Clipboard can be unavailable (permissions / insecure context). The catch branch must leave the
    // live region empty so a screen-reader user is never told a copy succeeded when it didn't.
    writeText.mockRejectedValue(new Error("clipboard blocked"));
    renderHeader("Strategy");

    fireEvent.click(screen.getByRole("button", { name: /copy link/i }));

    await waitFor(() => expect(writeText).toHaveBeenCalled());
    // Give any (incorrect) state update a chance to flush, then assert no "copied" announcement.
    expect(screen.getByRole("status")).not.toHaveTextContent(/copied/i);
  });
});
