import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BoardList } from "@/components/BoardList";
import type { Board } from "@/lib/db/schema";

// T5.4 — accessibility contract for the board list app chrome (NFR-7: keyboard navigation for the
// board list). The rendering/order/empty-state behaviour is already locked in list-view.test.tsx;
// here we lock that the list is an accessible, keyboard-navigable landmark and that its per-row
// controls have accessible names (so a screen-reader / keyboard user can act on a SPECIFIC board).

const NOW = new Date("2026-06-06T12:00:00.000Z");

function board(overrides: Partial<Board> = {}): Board {
  return {
    id: "abcdefghijklmnopqrstu",
    name: "Untitled board",
    createdAt: NOW,
    updatedAt: NOW,
    lastOpenedAt: null,
    ...overrides,
  };
}

describe("BoardList accessibility (NFR-7)", () => {
  it("exposes the list as a labelled navigation landmark", () => {
    render(
      <BoardList boards={[board({ id: "aaaaaaaaaaaaaaaaaaaaa", name: "Roadmap" })]} now={NOW} />,
    );
    // A named landmark lets assistive tech jump to the board list and announce what it is.
    expect(screen.getByRole("navigation", { name: /boards/i })).toBeInTheDocument();
  });

  it("gives each row's rename/delete controls an accessible name that names the board", () => {
    render(
      <BoardList
        boards={[board({ id: "aaaaaaaaaaaaaaaaaaaaa", name: "Roadmap" })]}
        now={NOW}
        onRename={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const rename = screen.getByRole("button", { name: /rename roadmap/i });
    const del = screen.getByRole("button", { name: /delete roadmap/i });
    expect(rename).toBeInTheDocument();
    expect(del).toBeInTheDocument();
  });

  it("each board's open link is reachable by its accessible name", () => {
    render(
      <BoardList
        boards={[
          board({ id: "aaaaaaaaaaaaaaaaaaaaa", name: "Roadmap" }),
          board({ id: "bbbbbbbbbbbbbbbbbbbbb", name: "Sprint" }),
        ]}
        now={NOW}
      />,
    );
    const nav = screen.getByRole("navigation", { name: /boards/i });
    expect(within(nav).getByRole("link", { name: /roadmap/i })).toHaveAttribute(
      "href",
      "/board/aaaaaaaaaaaaaaaaaaaaa",
    );
    expect(within(nav).getByRole("link", { name: /sprint/i })).toHaveAttribute(
      "href",
      "/board/bbbbbbbbbbbbbbbbbbbbb",
    );
  });
});
