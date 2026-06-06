// T6.3 — pure percentile helpers used by the perf-sanity e2e spec (e2e/perf-sanity.spec.ts) to summarise
// latency samples (p50, p95). Framework-agnostic (no Playwright, no tldraw, no DOM) per CONVENTIONS §4,
// so the percentile math is covered by the always-on `verify` lane rather than only inside an e2e run.
//
// We use the "nearest-rank" percentile: for a sorted ascending sample of length n, the p-th percentile
// is the value at rank ceil(p/100 * n) (1-indexed). This is deterministic, needs no interpolation, and
// is the conventional choice for small latency sample sets — we never invent a value between samples.

/**
 * The nearest-rank percentile of a numeric sample.
 *
 * @param samples - the observations (any order; not mutated — a copy is sorted ascending).
 * @param p - the percentile in (0, 100], e.g. 50 for p50, 95 for p95.
 * @returns the sample value at the nearest rank, or `null` for an empty sample.
 * @throws if `p` is not within (0, 100].
 */
export function percentile(samples: readonly number[], p: number): number | null {
  if (!(p > 0 && p <= 100)) {
    throw new RangeError(`percentile p must be in (0, 100], got ${p}`);
  }
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  // Nearest-rank: rank in 1..n, then back to a 0-based index.
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(rank, sorted.length) - 1;
  return sorted[index] ?? null;
}
