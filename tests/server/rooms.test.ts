import { describe, expect, it, vi } from "vitest";
import { newBoardId } from "@/lib/boards/schema";
import type { Logger } from "@/server/logger";
import {
  boardExists,
  connectionPath,
  logSocketSession,
  type RoomHandle,
  RoomRegistry,
  type SessionSocket,
  sessionIdFromUrl,
} from "@/server/rooms";

// A document record from a tldraw RoomSnapshot — we only read `state.typeName` to assert that a
// fresh room has loaded NO user shapes (i.e. no Postgres snapshot, deferred to T2.3).
type SnapshotRecord = { state: { typeName: string } };

// T2.2 — pure, unit-testable core of the sync server. The live ws/TLSocketRoom round-trip is
// Playwright-only (happy-dom cannot run a ws upgrade), so the verify lane covers exactly the two
// pieces it can: `/connect/:id` path parsing (reusing boardIdSchema) and the room-registry
// lifecycle (lazy create, cache/ref-count, eviction) via an INJECTED fake-room factory. No real
// WebSocket or TLSocketRoom is touched here (CONVENTIONS §5).

// A minimal fake that satisfies the RoomHandle shape the registry depends on. The registry must
// only lean on this surface so it stays unit-testable without a real TLSocketRoom.
function makeFakeRoom(overrides: Partial<RoomHandle> = {}): RoomHandle {
  return {
    getNumActiveSessions: () => 0,
    handleSocketConnect: () => {},
    close: () => {},
    ...overrides,
  };
}

describe("connectionPath()", () => {
  it("extracts the board id from a valid /connect/:id path", () => {
    const id = newBoardId();
    expect(connectionPath(`/connect/${id}`)).toBe(id);
  });

  it("extracts the board id when the url carries a query string", () => {
    const id = newBoardId();
    expect(connectionPath(`/connect/${id}?sessionId=abc`)).toBe(id);
  });

  it("returns null for /healthz", () => {
    expect(connectionPath("/healthz")).toBeNull();
  });

  it("returns null for the root path", () => {
    expect(connectionPath("/")).toBeNull();
  });

  it("returns null for /connect with no id", () => {
    expect(connectionPath("/connect/")).toBeNull();
    expect(connectionPath("/connect")).toBeNull();
  });

  it("returns null for a too-short id", () => {
    expect(connectionPath("/connect/tooshort")).toBeNull();
  });

  it("returns null for a too-long id", () => {
    expect(connectionPath(`/connect/${"a".repeat(22)}`)).toBeNull();
  });

  it("returns null for an id with illegal characters", () => {
    // 21 chars but contains '/', '?', '.', and whitespace — all outside the nanoid alphabet.
    expect(connectionPath("/connect/aaaaaaaaaa.aaaaaaaaa")).toBeNull();
    expect(connectionPath("/connect/aaaaaaaaaa aaaaaaaaa")).toBeNull();
  });

  it("returns null for a nested path beyond /connect/:id", () => {
    const id = newBoardId();
    expect(connectionPath(`/connect/${id}/extra`)).toBeNull();
  });

  it("returns null for undefined / empty input", () => {
    expect(connectionPath(undefined)).toBeNull();
    expect(connectionPath("")).toBeNull();
  });
});

describe("sessionIdFromUrl()", () => {
  // T2.4 — the sync protocol REQUIRES the server to reuse the client's own `sessionId` (the tldraw
  // client tags its handshake with it and ignores messages for any other session). The client sends
  // it as the `sessionId` query param on /connect; the server MUST NOT mint its own, or the canvas
  // hangs in `loading` forever. This helper extracts it.
  it("extracts the sessionId query param the tldraw client sends", () => {
    const id = newBoardId();
    expect(sessionIdFromUrl(`/connect/${id}?sessionId=TLDRAW_ABC&storeId=xyz`)).toBe("TLDRAW_ABC");
  });

  it("returns null when there is no sessionId param (server falls back to a generated id)", () => {
    const id = newBoardId();
    expect(sessionIdFromUrl(`/connect/${id}`)).toBeNull();
    expect(sessionIdFromUrl(`/connect/${id}?storeId=xyz`)).toBeNull();
  });

  it("returns null for undefined / empty input", () => {
    expect(sessionIdFromUrl(undefined)).toBeNull();
    expect(sessionIdFromUrl("")).toBeNull();
  });
});

describe("logSocketSession() — connect/disconnect wiring (T5.3, NFR-6)", () => {
  // NFR-6 names connect/disconnect FIRST. The logger LOGIC (record formatting) is proven in
  // logger.test.ts, but that doesn't prove the sync server actually CALLS it on a socket open/close
  // with the right fields. logSocketSession is the extracted call-site wiring the entrypoint uses, so
  // these unit tests close that integration-boundary gap (a regression that drops the close listener,
  // mis-nests it, or logs the wrong fields fails HERE — not only in the live e2e socket round-trip).

  // A fake `ws`-shaped socket: records the registered 'close' listener so the test can fire it. Only
  // the `on('close', …)` surface logSocketSession depends on is modelled (SessionSocket).
  function makeFakeSocket() {
    let closeListener: (() => void) | undefined;
    const socket: SessionSocket = {
      on: (event, listener) => {
        if (event === "close") closeListener = listener;
      },
    };
    return {
      socket,
      fireClose: () => {
        if (!closeListener) throw new Error("no 'close' listener was registered");
        closeListener();
      },
    };
  }

  // A logger that captures the (event, fields) of each info() call so we assert on structure not text.
  function makeCapturingLogger() {
    const info: Array<{ event: string; fields: Record<string, unknown> | undefined }> = [];
    const logger: Logger = {
      debug: () => {},
      info: (event, fields) => info.push({ event, fields }),
      warn: () => {},
      error: () => {},
    };
    return { logger, info };
  }

  it("emits a `connect` log immediately with { boardId, sessionId }", () => {
    const { socket } = makeFakeSocket();
    const { logger, info } = makeCapturingLogger();

    logSocketSession(socket, { boardId: "board-1", sessionId: "sess-1", logger });

    // The connect event fires the instant the session is admitted — before any close.
    expect(info).toHaveLength(1);
    expect(info[0]?.event).toBe("connect");
    expect(info[0]?.fields).toMatchObject({ boardId: "board-1", sessionId: "sess-1" });
  });

  it("emits a `disconnect` log with { boardId, sessionId } ONLY when the socket closes", () => {
    const { socket, fireClose } = makeFakeSocket();
    const { logger, info } = makeCapturingLogger();

    logSocketSession(socket, { boardId: "board-2", sessionId: "sess-2", logger });

    // Before the socket closes there is exactly one record (connect) — no premature disconnect.
    expect(info.map((r) => r.event)).toEqual(["connect"]);

    // The socket closes -> the registered close listener fires the disconnect log with the same fields.
    fireClose();
    expect(info.map((r) => r.event)).toEqual(["connect", "disconnect"]);
    expect(info[1]?.fields).toMatchObject({ boardId: "board-2", sessionId: "sess-2" });
  });
});

describe("boardExists() — upgrade-admission predicate (T5.1, board existence)", () => {
  // T5.1 closes the gap that connectionPath only validates id FORMAT: a well-formed but
  // nonexistent/deleted board id must NOT warm a room. The predicate calls getBoard(db, id) and
  // admits only when a row comes back. Asserted against a mocked db (no live Postgres), mirroring
  // the persistence.test.ts mock pattern.
  function mockDb(rows: unknown[]) {
    const where = vi.fn().mockResolvedValue(rows);
    const from = vi.fn().mockReturnValue({ where });
    const select = vi.fn().mockReturnValue({ from });
    return { select } as unknown as Parameters<typeof boardExists>[0];
  }

  it("admits (true) when the board exists in Postgres", async () => {
    const id = newBoardId();
    const db = mockDb([{ id, name: "Existing board" }]);
    await expect(boardExists(db, id)).resolves.toBe(true);
  });

  it("refuses (false) when no board has that id (never created or deleted)", async () => {
    const db = mockDb([]);
    await expect(boardExists(db, newBoardId())).resolves.toBe(false);
  });
});

describe("RoomRegistry", () => {
  // The async factory now returns a Promise<RoomHandle> (the default factory cold-loads a snapshot
  // from Postgres, T2.3). The fakes resolve immediately so the lifecycle assertions still hold.
  const fakeFactory = (overrides: Partial<RoomHandle> = {}) =>
    vi.fn(async () => makeFakeRoom(overrides));

  it("creates a room lazily and caches it (factory called once per id)", async () => {
    const createRoom = fakeFactory();
    const registry = new RoomRegistry({ createRoom });
    const id = newBoardId();

    const first = await registry.getOrCreateRoom(id);
    const second = await registry.getOrCreateRoom(id);

    expect(first).toBe(second);
    expect(createRoom).toHaveBeenCalledTimes(1);
  });

  it("shares one creation across concurrent connects for the same id", async () => {
    const createRoom = fakeFactory();
    const registry = new RoomRegistry({ createRoom });
    const id = newBoardId();

    // Two connects arrive before the first creation settles — they must share one room + one load.
    const [first, second] = await Promise.all([
      registry.getOrCreateRoom(id),
      registry.getOrCreateRoom(id),
    ]);

    expect(first).toBe(second);
    expect(createRoom).toHaveBeenCalledTimes(1);
  });

  it("creates distinct rooms for distinct ids", async () => {
    const createRoom = fakeFactory();
    const registry = new RoomRegistry({ createRoom });
    const a = newBoardId();
    const b = newBoardId();

    const roomA = await registry.getOrCreateRoom(a);
    const roomB = await registry.getOrCreateRoom(b);

    expect(roomA).not.toBe(roomB);
    expect(createRoom).toHaveBeenCalledTimes(2);
    expect(registry.size()).toBe(2);
  });

  it("passes the board id to the createRoom factory", async () => {
    const createRoom = fakeFactory();
    const registry = new RoomRegistry({ createRoom });
    const id = newBoardId();

    await registry.getOrCreateRoom(id);

    expect(createRoom).toHaveBeenCalledWith(id, expect.any(Function), expect.anything());
  });

  it("forwards the injected logger to the createRoom factory (T5.3 observability threading, NFR-6)", async () => {
    // T5.3 (NFR-6): the persister's success/failure logs must carry the boardId, so the logger is
    // threaded from the process entrypoint through the registry into the room factory (where the
    // persister is wired). Here we only assert the registry HANDS the factory the logger it was given;
    // the persister→logger routing on a real save failure is the DB-gated rooms.int.test.ts gate.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const createRoom = fakeFactory();
    const registry = new RoomRegistry({ createRoom, logger });
    const id = newBoardId();

    await registry.getOrCreateRoom(id);

    expect(createRoom).toHaveBeenCalledWith(id, expect.any(Function), logger);
  });

  it("evicts a room so a later getOrCreateRoom re-creates it", async () => {
    const createRoom = fakeFactory();
    const registry = new RoomRegistry({ createRoom });
    const id = newBoardId();

    const first = await registry.getOrCreateRoom(id);
    registry.evict(id);
    expect(registry.size()).toBe(0);

    const second = await registry.getOrCreateRoom(id);
    expect(second).not.toBe(first);
    expect(createRoom).toHaveBeenCalledTimes(2);
  });

  it("closes the room when it is evicted (falls back to close() when no dispose())", async () => {
    const close = vi.fn();
    const createRoom = fakeFactory({ close });
    const registry = new RoomRegistry({ createRoom });
    const id = newBoardId();

    await registry.getOrCreateRoom(id);
    // evict now returns the eviction promise (final-persist-then-close); await it for determinism.
    await registry.evict(id);

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("prefers dispose() (final persist + close) over close() when the room implements it", async () => {
    const close = vi.fn();
    const dispose = vi.fn(async () => {});
    const createRoom = fakeFactory({ close, dispose });
    const registry = new RoomRegistry({ createRoom });
    const id = newBoardId();

    await registry.getOrCreateRoom(id);
    await registry.evict(id);

    // The AC-5.2 durability barrier is dispose() — close() alone (no final persist) must NOT be used.
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it("evict on an unknown id is a no-op", () => {
    const createRoom = fakeFactory();
    const registry = new RoomRegistry({ createRoom });

    expect(() => registry.evict(newBoardId())).not.toThrow();
    expect(registry.size()).toBe(0);
  });

  it("reports isWarm() true only between create and evict", async () => {
    const createRoom = fakeFactory();
    const registry = new RoomRegistry({ createRoom });
    const id = newBoardId();

    expect(registry.isWarm(id)).toBe(false);
    await registry.getOrCreateRoom(id);
    expect(registry.isWarm(id)).toBe(true);
    registry.evict(id);
    expect(registry.isWarm(id)).toBe(false);
  });
});

describe("RoomRegistry onSessionRemoved wiring", () => {
  // The registry must hand each room an onSessionRemoved callback that evicts the room precisely
  // when the last session leaves (numSessionsRemaining === 0) — the AC-5.2 / eviction seam — and
  // leaves it warm while sessions remain.
  function buildRegistryCapturingCallback() {
    let captured: ((args: { numSessionsRemaining: number; sessionId: string }) => void) | undefined;
    const createRoom = vi.fn(async (_id: string, onSessionRemoved: typeof captured) => {
      captured = onSessionRemoved;
      return makeFakeRoom();
    });
    const registry = new RoomRegistry({ createRoom });
    return {
      registry,
      getCallback: () => {
        if (!captured) throw new Error("onSessionRemoved was never wired");
        return captured;
      },
    };
  }

  it("evicts the room when the last session leaves (numSessionsRemaining === 0)", async () => {
    const { registry, getCallback } = buildRegistryCapturingCallback();
    const id = newBoardId();

    await registry.getOrCreateRoom(id);
    expect(registry.size()).toBe(1);

    getCallback()({ numSessionsRemaining: 0, sessionId: "s1" });

    expect(registry.size()).toBe(0);
  });

  it("keeps the room warm when sessions remain (numSessionsRemaining > 0)", async () => {
    const { registry, getCallback } = buildRegistryCapturingCallback();
    const id = newBoardId();

    await registry.getOrCreateRoom(id);
    getCallback()({ numSessionsRemaining: 1, sessionId: "s1" });

    expect(registry.size()).toBe(1);
  });

  it("last-vs-only: one of two sessions leaving keeps the room warm; only the LAST leaving evicts it (AC-5.2)", async () => {
    // The core last-user-leave invariant: with two collaborators, the FIRST to leave reports a
    // remaining session (room stays warm so the peer keeps editing live state); only when the LAST
    // leaves (numSessionsRemaining === 0) is the room released. Models the e2e last-vs-only gate at
    // the unit level, against the same onSessionRemoved → evict wiring.
    const { registry, getCallback } = buildRegistryCapturingCallback();
    const id = newBoardId();

    await registry.getOrCreateRoom(id);
    expect(registry.isWarm(id)).toBe(true);

    // Two sessions joined (s1, s2); s1 leaves first → one remains. The room must NOT be evicted.
    getCallback()({ numSessionsRemaining: 1, sessionId: "s1" });
    expect(registry.isWarm(id)).toBe(true);
    expect(registry.size()).toBe(1);

    // The LAST session (s2) leaves → zero remaining → the room is evicted (final persist + close).
    getCallback()({ numSessionsRemaining: 0, sessionId: "s2" });
    expect(registry.isWarm(id)).toBe(false);
    expect(registry.size()).toBe(0);
  });
});

describe("RoomRegistry eviction durability (read-after-write race)", () => {
  // A manually-resolvable deferred so a test controls exactly when a room's final-persist dispose()
  // settles — modelling the window where the eviction's DB write is still in flight.
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it("getOrCreateRoom awaits a pending eviction's final persist before creating the next room", async () => {
    // The first room's dispose() (its final persist) is held open; a reconnect must NOT cold-load a
    // new room until that persist resolves — otherwise it would read a stale snapshot (finding 1).
    const finalPersist = deferred();
    const events: string[] = [];

    let call = 0;
    const createRoom = vi.fn(async () => {
      const n = ++call;
      events.push(`create#${n}`);
      return makeFakeRoom({
        dispose: async () => {
          events.push(`dispose#${n}-start`);
          await finalPersist.promise; // the in-flight final write
          events.push(`dispose#${n}-commit`);
        },
      });
    });
    const registry = new RoomRegistry({ createRoom });
    const id = newBoardId();

    await registry.getOrCreateRoom(id); // create#1
    const eviction = registry.evict(id); // dispose#1 starts but blocks on finalPersist

    // The reconnect arrives mid-eviction. It must queue behind the final persist, not create yet.
    let secondCreated = false;
    const reconnect = registry.getOrCreateRoom(id).then((room) => {
      secondCreated = true;
      return room;
    });

    // Let microtasks flush: the second room must STILL not exist — the persist hasn't committed.
    await Promise.resolve();
    await Promise.resolve();
    expect(secondCreated).toBe(false);
    expect(createRoom).toHaveBeenCalledTimes(1);

    // Commit the final write; only now may the next room be created (cold-loading the fresh state).
    finalPersist.resolve();
    await eviction;
    await reconnect;

    expect(secondCreated).toBe(true);
    expect(createRoom).toHaveBeenCalledTimes(2);
    // Ordering proof: the first room's write COMMITTED before the second room was created.
    expect(events).toEqual(["create#1", "dispose#1-start", "dispose#1-commit", "create#2"]);
  });

  it("a reconnect after eviction fully settles cold-creates a fresh room", async () => {
    const createRoom = vi.fn(async () => makeFakeRoom());
    const registry = new RoomRegistry({ createRoom });
    const id = newBoardId();

    const first = await registry.getOrCreateRoom(id);
    await registry.evict(id); // eviction fully settles (dispose resolves immediately)

    const second = await registry.getOrCreateRoom(id);
    expect(second).not.toBe(first);
    expect(createRoom).toHaveBeenCalledTimes(2);
    expect(registry.size()).toBe(1);
  });
});

// The default factory now cold-loads from Postgres (T2.3), so building a REAL room needs a live DB.
// Gated by DATABASE_URL: in the connection-less `verify` lane this is skipped; the live ws round-
// trip + durability are pinned by Playwright (e2e), per CONVENTIONS §5.
describe.skipIf(!process.env.DATABASE_URL)(
  "RoomRegistry default room (real TLSocketRoom + InMemorySyncStorage)",
  () => {
    // Guards ADR-0007: the default factory builds each room via the (non-deprecated) `storage`
    // option with InMemorySyncStorage. For a never-persisted board id `loadSnapshot` returns null,
    // so the fresh room has loaded NO user shapes. This pins the storage seam so a future change
    // cannot silently re-introduce the deprecated `initialSnapshot` path.
    it("constructs a real room that cold-loads from Postgres (no shapes for a fresh id)", async () => {
      const registry = new RoomRegistry();
      const id = newBoardId(); // never persisted -> loadSnapshot returns null

      const room = await registry.getOrCreateRoom(id);

      expect(typeof room.getNumActiveSessions).toBe("function");
      expect(room.getNumActiveSessions()).toBe(0);

      if (!room.getCurrentSnapshot) throw new Error("expected a real room with getCurrentSnapshot");
      const documents = room.getCurrentSnapshot().documents as SnapshotRecord[];
      const shapeCount = documents.filter((d) => d.state.typeName === "shape").length;
      expect(shapeCount).toBe(0);

      registry.evict(id);
    });
  },
);
