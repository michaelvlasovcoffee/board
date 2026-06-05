import { integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

// SOLE schema source (CONVENTIONS §4/§6): imported by BOTH the web app (metadata via API
// routes) and the sync server (canvas-state snapshots). Mirrors ARCHITECTURE §4 field-for-field.
// Never hand-edit generated SQL in drizzle/ — edit here, then db:generate -> db:migrate.

/**
 * Board metadata. The `id` is a client-supplied nanoid(21) (NFR-4: unguessable, >=21 chars) that
 * doubles as the sync room id; it is generated in app code (T1.2), so the column has no DB default.
 */
export const boards = pgTable("boards", {
  id: text("id").primaryKey(),
  name: text("name").notNull().default("Untitled board"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  // Nullable: set when a board is opened, drives most-recently-opened ordering (AC-1.2).
  lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }),
});

/**
 * Persisted canvas state, one row per board. `snapshot` is a tldraw RoomSnapshot stored as JSON
 * (jsonb, NOT bytea — ADR-0001). Written ONLY by the sync server (CONVENTIONS §7). Deleting a
 * board cascades its snapshot away (AC-1.4).
 */
export const boardSnapshots = pgTable("board_snapshots", {
  boardId: text("board_id")
    .primaryKey()
    .references(() => boards.id, { onDelete: "cascade" }),
  snapshot: jsonb("snapshot").notNull(),
  schemaVersion: integer("schema_version").notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Inferred row types for reuse (lib/types, API routes, persistence adapter).
export type Board = typeof boards.$inferSelect;
export type NewBoard = typeof boards.$inferInsert;
export type BoardSnapshot = typeof boardSnapshots.$inferSelect;
export type NewBoardSnapshot = typeof boardSnapshots.$inferInsert;
