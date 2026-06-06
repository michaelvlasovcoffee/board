// T2.2 — the pure, unit-testable core of the sync server.
//
// Two responsibilities, both exercised by the `npm run verify` lane (the live ws/TLSocketRoom
// round-trip is Playwright-only — happy-dom cannot run a ws upgrade, CONVENTIONS §5):
//   1. `connectionPath(url)` — parse + validate the `/connect/:id` route, reusing the canonical
//      `boardIdSchema` so a malformed/oversized id is rejected at the edge (NFR-4).
//   2. `RoomRegistry` — own the `Map<boardId, RoomHandle>`: lazily create one room per id, cache
//      it (ref-count), and evict it when the last session leaves. The room factory is INJECTABLE
//      so tests use a fake room; the default factory builds a real TLSocketRoom backed by
//      InMemorySyncStorage (ADR-0007).
//
// The web app must never import this module — the sync server is the only writer of canvas state
// (CONVENTIONS §4/§7).
import {
  InMemorySyncStorage,
  type RoomSnapshot,
  type RoomStoreMethods,
  TLSocketRoom,
  type WebSocketMinimal,
} from "@tldraw/sync-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { boardIdSchema } from "@/lib/boards/schema";
import { db } from "@/lib/db";
import type * as schema from "@/lib/db/schema";
import { createSnapshotPersister, loadSnapshot, saveSnapshot } from "@/server/persistence";

// The injectable db handle: the shared Drizzle client (or a compatible mock in tests). Mirrors the
// `SnapshotsDb` type in persistence.ts; kept here so the room wiring is db-injectable + unit-testable.
type RoomsDb = PostgresJsDatabase<typeof schema>;

// The slice of `TLSocketRoom` the registry + entrypoint depend on. Keeping it narrow lets unit
// tests inject a fake room without constructing real WebSockets. `getCurrentSnapshot` is optional
// so a fake room can omit it; the real TLSocketRoom always provides it.
export interface RoomHandle {
  getNumActiveSessions(): number;
  getCurrentSnapshot?(): RoomSnapshot;
  /**
   * Apply a document change transactionally — the real `TLSocketRoom.updateStore`. Optional so a
   * fake room can omit it; used by the DB-gated integration test to drive a real edit (and thus the
   * storage `onChange` -> debounced save) without a WebSocket.
   */
  updateStore?(updater: (store: RoomStoreMethods) => Promise<void> | void): Promise<void>;
  handleSocketConnect(opts: { sessionId: string; socket: WebSocketMinimal }): void;
  close(): void;
  /**
   * Persist the final state, then close the room. Awaited by the registry on eviction so the final
   * write COMMITS before the room is released and before a reconnect can cold-load (AC-5.2). The
   * default factory implements this as `await persister.flush()` then `close()`. Optional so a fake
   * room can omit it; the registry falls back to `close()` when absent.
   */
  dispose?(): Promise<void>;
}

// Args the room reports when a session is removed. Mirrors the `TLSocketRoom` onSessionRemoved
// payload (the fields the registry actually uses).
export interface SessionRemovedArgs {
  numSessionsRemaining: number;
  sessionId: string;
}

// A factory that builds a room for `boardId`, wiring the registry-provided `onSessionRemoved` so
// the registry can evict the room when its last session leaves. ASYNC because the default factory
// must cold-load the persisted snapshot from Postgres before seeding the room (T2.3, AC-5.3).
export type CreateRoom = (
  boardId: string,
  onSessionRemoved: (args: SessionRemovedArgs) => void,
) => Promise<RoomHandle>;

const CONNECT_PREFIX = "/connect/";

/**
 * Parse and validate a `/connect/:id` request path. Returns the board id when the path is exactly
 * `/connect/<valid board id>` (query string allowed); returns `null` for any other path, a missing
 * id, a nested path, or an id that fails `boardIdSchema` (wrong length / illegal characters).
 *
 * Validates the id FORMAT only — board-exists-in-DB and rate limiting are Phase 5 (T5.1).
 */
export function connectionPath(url: string | undefined): string | null {
  if (!url) return null;

  // Strip any query string / fragment; we only route on the pathname.
  const pathname = url.split(/[?#]/, 1)[0] ?? "";
  if (!pathname.startsWith(CONNECT_PREFIX)) return null;

  const rest = pathname.slice(CONNECT_PREFIX.length);
  // Reject nested paths (`/connect/:id/extra`) and an empty id (`/connect/`).
  if (rest.length === 0 || rest.includes("/")) return null;

  const parsed = boardIdSchema.safeParse(rest);
  return parsed.success ? parsed.data : null;
}

/**
 * Extract the `sessionId` query param the tldraw client puts on its `/connect` URL, or `null` when
 * absent. The sync protocol REQUIRES the server to reuse this exact id in `handleSocketConnect`: the
 * client tags its handshake/sync messages with it and discards anything for a different session, so
 * minting a fresh server-side id leaves the canvas stuck in `loading` forever. The entrypoint falls
 * back to a generated id only when the client sent none (e.g. a raw probe socket).
 */
export function sessionIdFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  // A relative request url ("/connect/:id?…"); resolve against a dummy base so URL can parse it.
  try {
    return new URL(url, "http://localhost").searchParams.get("sessionId");
  } catch {
    return null;
  }
}

/**
 * Build a real `TLSocketRoom` wired to Postgres persistence, against an INJECTED db handle (T2.3).
 * This is the heart of the persistence wiring — extracted from `defaultCreateRoom` so it can be
 * driven directly in a (DB-gated) integration test without a WebSocket. ADR-0007: use the
 * `storage` / InMemorySyncStorage option (NOT the deprecated `initialSnapshot` / `onDataChange`):
 *   - on init it cold-loads the board's snapshot and SEEDS the store with it (load-on-room-init,
 *     AC-5.3) — so the room comes up CONTAINING previously-saved shapes;
 *   - each DOCUMENT change schedules a debounced save (AC-5.1) — presence is ephemeral and never
 *     persisted (CONVENTIONS §7);
 *   - eviction calls `dispose()` to flush the final state to completion before closing (AC-5.2).
 */
export async function createPersistentRoom(
  database: RoomsDb,
  boardId: string,
  onSessionRemoved: (args: SessionRemovedArgs) => void,
): Promise<RoomHandle> {
  // Cold-load the persisted snapshot (null -> a fresh empty room). This is "load on room init".
  const loaded = await loadSnapshot(database, boardId);

  // Debounced writer: each storage `onChange` re-arms the timer; one write follows the last change.
  // A failed debounced save (e.g. the board was deleted mid-session → FK violation) is logged, NEVER
  // thrown — the sync server is long-lived and shared by every board's room, so an unhandled rejection
  // here would take the whole process (and all other boards) down.
  const persister = createSnapshotPersister({
    save: () => saveSnapshot(database, boardId, room.getCurrentSnapshot()),
    onError: (err) => console.error(`[sync] snapshot save failed board=${boardId}`, err),
  });

  const storage = new InMemorySyncStorage({
    snapshot: loaded ?? undefined,
    // DOCUMENT changes only (presence is ephemeral, never persisted — CONVENTIONS §7).
    onChange: () => persister.scheduleSave(),
  });

  const room = new TLSocketRoom({
    storage,
    onSessionRemoved: (_room, args) => {
      // Report to the registry; when the last session leaves it drives eviction, which AWAITS the
      // final persist via `dispose()` below before closing (AC-5.2). We do NOT flush here: a
      // fire-and-forget flush could race a reconnect, and the awaited eviction is the durable path.
      onSessionRemoved({
        numSessionsRemaining: args.numSessionsRemaining,
        sessionId: args.sessionId,
      });
    },
  });

  // `dispose` is the AC-5.2 durability barrier: flush the (possibly in-flight) debounced save to
  // COMPLETION, THEN close the room. The registry awaits this before dropping the board so a
  // reconnect can never cold-load a stale snapshot while the final write is still committing.
  return Object.assign(room, {
    async dispose(): Promise<void> {
      await persister.flush();
      room.close();
    },
  });
}

// The default room factory used in production: `createPersistentRoom` bound to the shared Drizzle
// client. Injectable in the registry so tests substitute a fake room (no DB, no WebSocket).
function defaultCreateRoom(
  boardId: string,
  onSessionRemoved: (args: SessionRemovedArgs) => void,
): Promise<RoomHandle> {
  return createPersistentRoom(db, boardId, onSessionRemoved);
}

/**
 * Owns the live set of rooms — one `TLSocketRoom` per board id. Rooms are created lazily on first
 * connect, cached, and evicted when their last session leaves.
 */
export class RoomRegistry {
  // The in-flight-or-resolved room creation per board id. Caching the PROMISE (not the resolved
  // room) makes concurrent connects for the same board share one room + one cold-load — the second
  // connect awaits the first's creation instead of racing a duplicate room/snapshot read.
  private readonly rooms = new Map<string, Promise<RoomHandle>>();
  // Evictions in progress per board id: the promise that resolves once the room's FINAL persist has
  // committed and the room is closed. `getOrCreateRoom` awaits any pending eviction for the same id
  // before cold-loading, so a reconnect that lands inside the final-save window reads the FRESH row,
  // not a stale one (closes the read-after-write race; AC-5.2/AC-5.4 durability).
  private readonly evicting = new Map<string, Promise<void>>();
  private readonly createRoom: CreateRoom;

  constructor(opts: { createRoom?: CreateRoom } = {}) {
    this.createRoom = opts.createRoom ?? defaultCreateRoom;
  }

  /**
   * Return the existing room for `boardId`, creating (and caching) it on first request. Async
   * because creating a room cold-loads its snapshot from Postgres (AC-5.3). Concurrent callers for
   * the same id share the one in-flight creation. If the room is mid-eviction (its final persist is
   * still committing), this AWAITS that eviction first so the new room cold-loads the just-saved
   * state rather than a stale snapshot.
   */
  getOrCreateRoom(boardId: string): Promise<RoomHandle> {
    const existing = this.rooms.get(boardId);
    if (existing) return existing;

    // A pending eviction means the previous room's final write may still be in flight. Chain creation
    // AFTER it commits so the cold-load below reads the freshest snapshot (read-after-write safety).
    const pendingEviction = this.evicting.get(boardId);
    const create = () =>
      this.createRoom(boardId, ({ numSessionsRemaining }) => {
        if (numSessionsRemaining === 0) {
          // Last session left: evict (final persist + close), awaited internally for durability.
          void this.evict(boardId);
        }
      });

    const creating = pendingEviction
      ? pendingEviction.then(create, create) // proceed whether the prior eviction resolved or rejected
      : create();
    this.rooms.set(boardId, creating);

    // If creation rejects (e.g. a failed snapshot load), don't poison the cache — forget it so the
    // next connect can retry.
    creating.catch(() => {
      if (this.rooms.get(boardId) === creating) {
        this.rooms.delete(boardId);
      }
    });

    return creating;
  }

  /**
   * Evict the room for `boardId`: persist its final state, then close it, then forget it. The
   * registry entry is dropped immediately (so a fresh connect cold-loads again) but the actual DROP
   * of the eviction-tracking entry only happens AFTER the final persist commits — `getOrCreateRoom`
   * awaits that, so a reconnect can never cold-load a snapshot older than the departing session's
   * last edit (AC-5.2). Returns the eviction promise; a no-op (resolved) if no such room exists.
   */
  evict(boardId: string): Promise<void> {
    const creating = this.rooms.get(boardId);
    if (!creating) return this.evicting.get(boardId) ?? Promise.resolve();
    this.rooms.delete(boardId);

    // Dispose persists-then-closes (final write commits before release). Fall back to a plain close
    // for fake rooms that don't implement dispose. Errors are swallowed so eviction always settles.
    const done = creating
      .then((room) => (room.dispose ? room.dispose() : room.close()))
      .catch(() => {})
      .finally(() => {
        // Only clear if this is still the tracked eviction (a re-create+re-evict could replace it).
        if (this.evicting.get(boardId) === done) this.evicting.delete(boardId);
      });
    this.evicting.set(boardId, done);
    return done;
  }

  /** Number of currently-registered (warm) rooms. */
  size(): number {
    return this.rooms.size;
  }

  /** Whether a room for `boardId` is currently warm (created and not yet evicted). */
  isWarm(boardId: string): boolean {
    return this.rooms.has(boardId);
  }
}
