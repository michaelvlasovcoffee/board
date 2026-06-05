import { describe, expect, it } from "vitest";

// Phase 0 smoke: proves the Vitest runner (part of `npm run verify`) is wired up and green.
// Real behavioral tests arrive per ROADMAP task, each pinning an AC-* before implementation.
describe("smoke", () => {
  it("runs the unit test runner", () => {
    expect(1 + 1).toBe(2);
  });
});
