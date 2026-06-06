import { describe, expect, it } from "vitest";
import { percentile } from "@/lib/perf";

// T6.3 — the pure percentile math the perf-sanity e2e spec uses to summarise latency samples (p50/p95).
// Kept framework-agnostic (CONVENTIONS §4) so it's covered by the always-on `verify` lane, not only when
// the heavy Playwright perf spec runs. Nearest-rank semantics: the p-th percentile is the sample at rank
// ceil(p/100 * n) (1-indexed) — no interpolation, never a value between samples.

describe("percentile", () => {
  it("returns null for an empty sample (nothing to summarise)", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([], 95)).toBeNull();
  });

  it("returns the only value for a single-sample set at any percentile", () => {
    expect(percentile([42], 50)).toBe(42);
    expect(percentile([42], 95)).toBe(42);
  });

  it("computes p50 (median by nearest rank) of a sorted sample", () => {
    // n=10, rank = ceil(0.5*10) = 5 → 1-indexed 5th value (0-based index 4) = 50.
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50)).toBe(50);
  });

  it("computes p95 by nearest rank", () => {
    // n=10, rank = ceil(0.95*10) = 10 → the last value = 100.
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95)).toBe(100);
  });

  it("does not require the input to be pre-sorted (and does not mutate it)", () => {
    const samples = [100, 10, 50, 30, 90, 20, 70, 40, 80, 60];
    const before = [...samples];
    expect(percentile(samples, 50)).toBe(50);
    expect(samples).toEqual(before);
  });

  it("clamps rank to the last sample at p100", () => {
    expect(percentile([1, 2, 3], 100)).toBe(3);
  });

  it("throws for a percentile outside (0, 100]", () => {
    expect(() => percentile([1, 2, 3], 0)).toThrow(RangeError);
    expect(() => percentile([1, 2, 3], 101)).toThrow(RangeError);
    expect(() => percentile([1, 2, 3], -5)).toThrow(RangeError);
  });
});
