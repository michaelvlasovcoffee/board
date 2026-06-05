import { afterEach, beforeEach, describe, expect, it } from "vitest";

// T1.1 — the shared Drizzle client contract. Pure/unit lane (part of `npm run verify`):
// we assert the env validation (Zod) and the query-surface shape WITHOUT opening a real
// Postgres connection. Live round-trips belong to T1.2 integration tests / Phase 2 E2E.
//
// Note: reading a query method off `db` lazily builds the postgres-js client. postgres-js is
// itself lazy about connecting (no socket until a statement runs), so providing a syntactically
// valid DATABASE_URL is enough to inspect the surface without touching a real database.

describe("lib/db env validation", () => {
  it("rejects a missing DATABASE_URL", async () => {
    const { parseDatabaseUrl } = await import("@/lib/db/env");
    expect(() => parseDatabaseUrl({})).toThrow();
  });

  it("rejects an empty DATABASE_URL", async () => {
    const { parseDatabaseUrl } = await import("@/lib/db/env");
    expect(() => parseDatabaseUrl({ DATABASE_URL: "" })).toThrow();
  });

  it("rejects a non-postgres DATABASE_URL", async () => {
    const { parseDatabaseUrl } = await import("@/lib/db/env");
    expect(() => parseDatabaseUrl({ DATABASE_URL: "mysql://x/y" })).toThrow();
  });

  it("accepts a valid postgres:// URL", async () => {
    const { parseDatabaseUrl } = await import("@/lib/db/env");
    const url = "postgres://board:board@localhost:5432/board";
    expect(parseDatabaseUrl({ DATABASE_URL: url })).toBe(url);
  });

  it("accepts a valid postgresql:// URL", async () => {
    const { parseDatabaseUrl } = await import("@/lib/db/env");
    const url = "postgresql://board:board@localhost:5432/board";
    expect(parseDatabaseUrl({ DATABASE_URL: url })).toBe(url);
  });
});

describe("lib/db client surface", () => {
  const prev = process.env.DATABASE_URL;
  beforeEach(() => {
    process.env.DATABASE_URL = "postgres://board:board@localhost:5432/board";
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prev;
  });

  it("exports a Drizzle `db` with a query surface (no connection opened at import)", async () => {
    const mod = await import("@/lib/db");
    expect(mod.db).toBeDefined();
    expect(typeof mod.db.select).toBe("function");
    expect(typeof mod.db.insert).toBe("function");
    expect(typeof mod.db.update).toBe("function");
    expect(typeof mod.db.delete).toBe("function");
  });

  it("re-exports the schema tables for convenience", async () => {
    const mod = await import("@/lib/db");
    expect(mod.boards).toBeDefined();
    expect(mod.boardSnapshots).toBeDefined();
  });
});
