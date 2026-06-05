// T1.3 — pure, dependency-free formatting of a board's last-opened time (AC-1.2 row label). Kept
// separate from the async Server Component so it is unit-testable in the fast `verify` lane (no
// date library — native Date/Intl only, CLAUDE.md "no new dependencies").

// Calendar fallback for opens older than a week: a stable, human absolute date (e.g. "Jan 15, 2026").
const ABSOLUTE_DATE = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
});

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

function unit(count: number, noun: string): string {
  return `Opened ${count} ${noun}${count === 1 ? "" : "s"} ago`;
}

/**
 * Format a board's `last_opened_at` into a short human label for the board list.
 *
 * - `null` (never opened) → "Never opened".
 * - within the last minute → "Opened just now".
 * - minutes / hours / days within a week → relative ("Opened 5 minutes ago", "Opened 1 day ago").
 * - older than a week → an absolute calendar date ("Opened on Jan 15, 2026").
 *
 * `now` is injectable so the output is deterministic under test; it defaults to the current time.
 * Accepts a `Date` or an ISO string (the API/JSON serializes timestamps to strings).
 */
export function formatLastOpened(
  lastOpenedAt: Date | string | null,
  now: Date = new Date(),
): string {
  if (lastOpenedAt === null) {
    return "Never opened";
  }
  const then = typeof lastOpenedAt === "string" ? new Date(lastOpenedAt) : lastOpenedAt;
  const elapsed = now.getTime() - then.getTime();

  if (elapsed < MINUTE_MS) {
    return "Opened just now";
  }
  if (elapsed < HOUR_MS) {
    return unit(Math.floor(elapsed / MINUTE_MS), "minute");
  }
  if (elapsed < DAY_MS) {
    return unit(Math.floor(elapsed / HOUR_MS), "hour");
  }
  if (elapsed < WEEK_MS) {
    return unit(Math.floor(elapsed / DAY_MS), "day");
  }
  return `Opened on ${ABSOLUTE_DATE.format(then)}`;
}
