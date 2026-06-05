import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BoardList } from "@/components/BoardList";
import type { Board } from "@/lib/db/schema";

// T1.3 — deterministic component test of the board-list VIEW contract (AC-1.2). The async Server
// Component (app/boards/page.tsx) that fetches the data is Playwright-tested (CONVENTIONS §5); here
// we lock the pure presentational pieces: each row shows the board name, links to /board/{id} and
// renders a last-opened label, plus the empty state for []. No router/DB — fast `verify` lane.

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

describe("BoardList", () => {
  it("renders one linked row per board with name + last-opened label", () => {
    const boards: Board[] = [
      board({ id: "aaaaaaaaaaaaaaaaaaaaa", name: "Roadmap", lastOpenedAt: null }),
      board({
        id: "bbbbbbbbbbbbbbbbbbbbb",
        name: "Sprint plan",
        lastOpenedAt: new Date(NOW.getTime() - 10_000),
      }),
    ];

    render(<BoardList boards={boards} now={NOW} />);

    const first = screen.getByRole("link", { name: /Roadmap/i });
    expect(first).toHaveAttribute("href", "/board/aaaaaaaaaaaaaaaaaaaaa");
    expect(within(first).getByText("Never opened")).toBeInTheDocument();

    const second = screen.getByRole("link", { name: /Sprint plan/i });
    expect(second).toHaveAttribute("href", "/board/bbbbbbbbbbbbbbbbbbbbb");
    expect(within(second).getByText("Opened just now")).toBeInTheDocument();
  });

  it("preserves the order it is given (caller supplies MRU order)", () => {
    const boards: Board[] = [
      board({ id: "ccccccccccccccccccccc", name: "Most recent" }),
      board({ id: "ddddddddddddddddddddd", name: "Older" }),
    ];

    render(<BoardList boards={boards} now={NOW} />);

    const links = screen.getAllByRole("link");
    expect(links[0]).toHaveTextContent("Most recent");
    expect(links[1]).toHaveTextContent("Older");
  });

  it("renders an empty state and no links when there are no boards", () => {
    render(<BoardList boards={[]} now={NOW} />);

    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(screen.getByText(/no boards yet/i)).toBeInTheDocument();
  });
});
