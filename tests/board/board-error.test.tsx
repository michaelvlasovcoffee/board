import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BoardError from "@/app/board/[id]/error";

// T3.2 review fix — coverage for the board route error boundary (app/board/[id]/error.tsx). It's a
// 'use client' Next.js error.tsx (no async, no DB), so it's directly renderable in the fast `verify`
// lane: assert it degrades to a recoverable view (heading + retry + link back), wires "Try again" to
// `reset`, and reports the caught error once for diagnosis.

describe("BoardError route boundary", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("renders a recoverable view: heading, a retry button, and a link back to /boards", () => {
    const reset = vi.fn();
    render(<BoardError error={new Error("boom")} reset={reset} />);

    expect(screen.getByRole("heading", { name: /something went wrong/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /back to your boards/i })).toHaveAttribute(
      "href",
      "/boards",
    );

    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("reports the caught error for diagnosis (does not silently swallow it)", () => {
    render(<BoardError error={new Error("diagnostic")} reset={() => {}} />);
    expect(errorSpy).toHaveBeenCalled();
  });
});
