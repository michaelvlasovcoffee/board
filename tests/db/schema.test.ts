import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { boardSnapshots, boards } from "@/lib/db/schema";

// T1.1 — pins the schema contract to ARCHITECTURE §4, field-for-field.
// Pure introspection via Drizzle's getTableConfig: NO live DB, so it runs inside `npm run verify`.
// Live round-trips belong to T1.2 (CRUD integration) and Phase 2 (persistence E2E).

type ColMeta = {
  name: string;
  columnType: string;
  notNull: boolean;
  primary: boolean;
  hasDefault: boolean;
  default: unknown;
};

function columnsByName(table: typeof boards | typeof boardSnapshots): Map<string, ColMeta> {
  const cfg = getTableConfig(table);
  const map = new Map<string, ColMeta>();
  for (const c of cfg.columns) {
    map.set(c.name, {
      name: c.name,
      columnType: c.columnType,
      notNull: c.notNull,
      primary: c.primary,
      hasDefault: c.hasDefault,
      default: c.default,
    });
  }
  return map;
}

describe("boards table (ARCHITECTURE §4)", () => {
  const cfg = getTableConfig(boards);
  const cols = columnsByName(boards);

  it("maps to the snake_case SQL table name `boards`", () => {
    expect(cfg.name).toBe("boards");
  });

  it("has exactly the §4 columns with snake_case SQL names", () => {
    expect([...cols.keys()].sort()).toEqual(
      ["created_at", "id", "last_opened_at", "name", "updated_at"].sort(),
    );
  });

  it("id: text PRIMARY KEY NOT NULL (nanoid room id, supplied by app)", () => {
    const c = cols.get("id");
    expect(c?.columnType).toBe("PgText");
    expect(c?.primary).toBe(true);
    expect(c?.notNull).toBe(true);
    expect(c?.hasDefault).toBe(false);
  });

  it("name: text NOT NULL DEFAULT 'Untitled board'", () => {
    const c = cols.get("name");
    expect(c?.columnType).toBe("PgText");
    expect(c?.notNull).toBe(true);
    expect(c?.hasDefault).toBe(true);
    expect(c?.default).toBe("Untitled board");
  });

  it("created_at: timestamptz NOT NULL DEFAULT now()", () => {
    const c = cols.get("created_at");
    expect(c?.columnType).toBe("PgTimestamp");
    expect(c?.notNull).toBe(true);
    expect(c?.hasDefault).toBe(true);
  });

  it("updated_at: timestamptz NOT NULL DEFAULT now()", () => {
    const c = cols.get("updated_at");
    expect(c?.columnType).toBe("PgTimestamp");
    expect(c?.notNull).toBe(true);
    expect(c?.hasDefault).toBe(true);
  });

  it("last_opened_at: timestamptz NULLABLE (MRU ordering, set on open)", () => {
    const c = cols.get("last_opened_at");
    expect(c?.columnType).toBe("PgTimestamp");
    expect(c?.notNull).toBe(false);
    expect(c?.hasDefault).toBe(false);
  });

  it("timestamp columns carry timezone (withTimezone)", () => {
    for (const name of ["created_at", "updated_at", "last_opened_at"]) {
      const col = cfg.columns.find((c) => c.name === name);
      // PgTimestamp exposes `withTimezone` on the column instance.
      expect((col as unknown as { withTimezone: boolean }).withTimezone).toBe(true);
    }
  });

  it("has no foreign keys (boards is the parent table)", () => {
    expect(cfg.foreignKeys.length).toBe(0);
  });
});

describe("board_snapshots table (ARCHITECTURE §4)", () => {
  const cfg = getTableConfig(boardSnapshots);
  const cols = columnsByName(boardSnapshots);

  it("maps to the snake_case SQL table name `board_snapshots`", () => {
    expect(cfg.name).toBe("board_snapshots");
  });

  it("has exactly the §4 columns with snake_case SQL names", () => {
    expect([...cols.keys()].sort()).toEqual(
      ["board_id", "schema_version", "snapshot", "updated_at"].sort(),
    );
  });

  it("board_id: text PRIMARY KEY NOT NULL", () => {
    const c = cols.get("board_id");
    expect(c?.columnType).toBe("PgText");
    expect(c?.primary).toBe(true);
    expect(c?.notNull).toBe(true);
  });

  it("snapshot: jsonb NOT NULL (tldraw RoomSnapshot as JSON — ADR-0001, NOT bytea)", () => {
    const c = cols.get("snapshot");
    expect(c?.columnType).toBe("PgJsonb");
    expect(c?.notNull).toBe(true);
  });

  it("schema_version: integer NOT NULL DEFAULT 1", () => {
    const c = cols.get("schema_version");
    expect(c?.columnType).toBe("PgInteger");
    expect(c?.notNull).toBe(true);
    expect(c?.hasDefault).toBe(true);
    expect(c?.default).toBe(1);
  });

  it("updated_at: timestamptz NOT NULL DEFAULT now()", () => {
    const c = cols.get("updated_at");
    expect(c?.columnType).toBe("PgTimestamp");
    expect(c?.notNull).toBe(true);
    expect(c?.hasDefault).toBe(true);
    const col = cfg.columns.find((x) => x.name === "updated_at");
    expect((col as unknown as { withTimezone: boolean }).withTimezone).toBe(true);
  });

  it("board_id FK references boards.id ON DELETE CASCADE (AC-1.4 delete cascades canvas state)", () => {
    expect(cfg.foreignKeys.length).toBe(1);
    const fk = cfg.foreignKeys[0];
    expect(fk).toBeDefined();
    if (!fk) return;
    const ref = fk.reference();
    expect(ref.columns.map((c) => c.name)).toEqual(["board_id"]);
    expect(ref.foreignColumns.map((c) => c.name)).toEqual(["id"]);
    expect(getTableConfig(ref.foreignTable).name).toBe("boards");
    expect(fk.onDelete).toBe("cascade");
  });
});
