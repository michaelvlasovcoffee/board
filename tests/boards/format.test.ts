import { describe, expect, it } from "vitest";
import { formatLastOpened } from "@/lib/boards/format";

// T1.3 — pure unit tests for the last-opened time formatter (AC-1.2: each row shows a last-opened
// time). Kept pure/deterministic (an injected `now`) so it runs in the fast `verify` lane with no
// flakiness — the async RSC that consumes it is Playwright-tested (CONVENTIONS §5).

const NOW = new Date("2026-06-06T12:00:00.000Z");

describe("formatLastOpened", () => {
  it("returns a 'Never opened' fallback when last-opened is null", () => {
    expect(formatLastOpened(null, NOW)).toBe("Never opened");
  });

  it("reports just-now for a moment within the last minute", () => {
    const tenSecondsAgo = new Date(NOW.getTime() - 10_000);
    expect(formatLastOpened(tenSecondsAgo, NOW)).toBe("Opened just now");
  });

  it("reports whole minutes ago (singular vs plural)", () => {
    const oneMinuteAgo = new Date(NOW.getTime() - 60_000);
    const fiveMinutesAgo = new Date(NOW.getTime() - 5 * 60_000);
    expect(formatLastOpened(oneMinuteAgo, NOW)).toBe("Opened 1 minute ago");
    expect(formatLastOpened(fiveMinutesAgo, NOW)).toBe("Opened 5 minutes ago");
  });

  it("reports whole hours ago (singular vs plural)", () => {
    const oneHourAgo = new Date(NOW.getTime() - 60 * 60_000);
    const threeHoursAgo = new Date(NOW.getTime() - 3 * 60 * 60_000);
    expect(formatLastOpened(oneHourAgo, NOW)).toBe("Opened 1 hour ago");
    expect(formatLastOpened(threeHoursAgo, NOW)).toBe("Opened 3 hours ago");
  });

  it("reports whole days ago (singular vs plural)", () => {
    const oneDayAgo = new Date(NOW.getTime() - 24 * 60 * 60_000);
    const fourDaysAgo = new Date(NOW.getTime() - 4 * 24 * 60 * 60_000);
    expect(formatLastOpened(oneDayAgo, NOW)).toBe("Opened 1 day ago");
    expect(formatLastOpened(fourDaysAgo, NOW)).toBe("Opened 4 days ago");
  });

  it("falls back to an absolute calendar date beyond a week", () => {
    const longAgo = new Date("2026-01-15T08:30:00.000Z");
    const label = formatLastOpened(longAgo, NOW);
    // Stable, locale-independent assertion: it stops using relative phrasing and names the date.
    expect(label.startsWith("Opened on ")).toBe(true);
    expect(label).toContain("2026");
  });

  it("accepts an ISO string (as serialized by the API/JSON) as well as a Date", () => {
    const tenSecondsAgo = new Date(NOW.getTime() - 10_000).toISOString();
    expect(formatLastOpened(tenSecondsAgo, NOW)).toBe("Opened just now");
  });
});
