// Shared Drizzle client — SERVER-ONLY. Imported by both the web app (T1.2 API routes / RSC) and
// the persistent sync server (Phase 2 persistence). It opens a Postgres connection and reads
// DATABASE_URL, so it must NEVER reach the browser bundle (NFR-4). Do not import from a
// 'use client' component.
//
// The client is built lazily on first use: env validation and the postgres-js connection are
// deferred until a query method (select/insert/update/delete/…) is first accessed. This keeps the
// module import side-effect-free (no env requirement, no socket) so it is safe in the
// `npm run verify` unit lane, while production/integration validate DATABASE_URL the moment a
// query is issued.
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { parseDatabaseUrl } from "./env";
import * as schema from "./schema";

type Schema = typeof schema;
type Db = PostgresJsDatabase<Schema>;

let instance: Db | undefined;

function getDb(): Db {
  if (!instance) {
    const url = parseDatabaseUrl(process.env);
    instance = drizzle(postgres(url), { schema });
  }
  return instance;
}

// Lazy proxy: exposes the full Drizzle query surface, but only constructs the real client (and
// thus connects) when a property is actually read/called.
export const db = new Proxy({} as Db, {
  get(_target, prop, receiver) {
    return Reflect.get(getDb(), prop, receiver);
  },
  has(_target, prop) {
    return Reflect.has(getDb(), prop);
  },
}) as Db;

export type { Board, BoardSnapshot, NewBoard, NewBoardSnapshot } from "./schema";
export { boardSnapshots, boards } from "./schema";
