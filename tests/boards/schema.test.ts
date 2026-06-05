import { describe, expect, it } from "vitest";
import {
  boardIdSchema,
  createBoardBodySchema,
  newBoardId,
  renameBoardBodySchema,
} from "@/lib/boards/schema";

// T1.2 — pure validation + id-minting contract. Always runs in `npm run verify` (no DB).
// Pins NFR-4 (unguessable >=21-char id) and the Zod request validators (CONVENTIONS §2).

const NANOID_ALPHABET = /^[A-Za-z0-9_-]+$/;

describe("newBoardId()", () => {
  it("returns a 21-char url-safe string (NFR-4: >=21-char nanoid)", () => {
    const id = newBoardId();
    expect(id).toHaveLength(21);
    expect(id).toMatch(NANOID_ALPHABET);
  });

  it("is unique across many calls (unguessable, AC-1.1)", () => {
    const n = 1000;
    const ids = new Set<string>();
    for (let i = 0; i < n; i++) {
      ids.add(newBoardId());
    }
    expect(ids.size).toBe(n);
  });
});

describe("createBoardBodySchema", () => {
  it("accepts an empty body (name defaults at the DB layer)", () => {
    expect(createBoardBodySchema.parse({})).toEqual({});
  });

  it("accepts a body with a trimmed non-empty name", () => {
    expect(createBoardBodySchema.parse({ name: "Sprint plan" })).toEqual({
      name: "Sprint plan",
    });
  });

  it("trims surrounding whitespace from name", () => {
    expect(createBoardBodySchema.parse({ name: "  Hi  " })).toEqual({ name: "Hi" });
  });

  it("rejects an empty-string name", () => {
    expect(() => createBoardBodySchema.parse({ name: "" })).toThrow();
  });

  it("rejects a whitespace-only name", () => {
    expect(() => createBoardBodySchema.parse({ name: "   " })).toThrow();
  });

  it("rejects a non-string name", () => {
    expect(() => createBoardBodySchema.parse({ name: 123 })).toThrow();
  });

  it("rejects an oversized name", () => {
    expect(() => createBoardBodySchema.parse({ name: "x".repeat(201) })).toThrow();
  });
});

describe("renameBoardBodySchema", () => {
  it("accepts and trims a valid name", () => {
    expect(renameBoardBodySchema.parse({ name: "  Renamed  " })).toEqual({
      name: "Renamed",
    });
  });

  it("requires a name (rejects empty body)", () => {
    expect(() => renameBoardBodySchema.parse({})).toThrow();
  });

  it("rejects an empty-string name", () => {
    expect(() => renameBoardBodySchema.parse({ name: "" })).toThrow();
  });

  it("rejects a whitespace-only name", () => {
    expect(() => renameBoardBodySchema.parse({ name: "   " })).toThrow();
  });

  it("rejects a non-string name", () => {
    expect(() => renameBoardBodySchema.parse({ name: null })).toThrow();
  });

  it("rejects an oversized name", () => {
    expect(() => renameBoardBodySchema.parse({ name: "x".repeat(201) })).toThrow();
  });
});

describe("boardIdSchema", () => {
  it("accepts a freshly minted nanoid", () => {
    const id = newBoardId();
    expect(boardIdSchema.parse(id)).toBe(id);
  });

  it("rejects an id that is too short", () => {
    expect(() => boardIdSchema.parse("abc")).toThrow();
  });

  it("rejects an id that is too long", () => {
    expect(() => boardIdSchema.parse("x".repeat(22))).toThrow();
  });

  it("rejects an id with non-url-safe characters", () => {
    expect(() => boardIdSchema.parse("!@#$%^&*()_+{}|:<>?12")).toThrow();
  });

  it("rejects a non-string id", () => {
    expect(() => boardIdSchema.parse(12345)).toThrow();
  });
});
