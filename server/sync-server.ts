// Board sync server — the persistent process that owns realtime canvas state.
//
// T2.2: the HTTP + WebSocket skeleton. It answers `GET /healthz` (NFR-6 liveness) and upgrades
// `WS /connect/:id` to one TLSocketRoom per board id (lazily created + ref-counted by the
// RoomRegistry; ADR-0007). The unit-testable core — path parsing and the room lifecycle — lives in
// `server/rooms.ts`; this file is the thin process entrypoint (env load, HTTP server, ws upgrade).
//
// Scope: T2.2 is a SKELETON. Rooms start empty (in-memory, no snapshot). Postgres persistence and
// debounced save land in T2.3; board-exists-in-DB validation + rate limiting are Phase 5 (T5.1).
// Here we only validate the board-id FORMAT (via `connectionPath` -> boardIdSchema).
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { connectionPath, RoomRegistry, sessionIdFromUrl } from "./rooms";

// Load local env when present (Node >= 20.6). In prod the host injects real env vars.
try {
  process.loadEnvFile(".env.local");
} catch {
  // no .env.local — rely on the ambient environment.
}

const PORT = Number(process.env.SYNC_PORT ?? 5858);

// Opt-in test seam (default OFF). When `SYNC_DEBUG=1`, expose `GET /debug/rooms` reporting registry
// state so e2e can assert the live TLSocketRoom.onSessionRemoved -> evict path actually fires after
// the last socket closes (the AC-5.2 seam). Never enabled in production — it would leak internal
// room ids — so the route 404s unless the flag is set.
const DEBUG_ROOMS = process.env.SYNC_DEBUG === "1";

const registry = new RoomRegistry();

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  // `GET /debug/rooms?id=<boardId>` -> { size, warm }. Gated behind SYNC_DEBUG (see above).
  if (DEBUG_ROOMS && req.method === "GET" && req.url?.startsWith("/debug/rooms")) {
    const id = new URL(req.url, `http://localhost:${PORT}`).searchParams.get("id");
    const body = JSON.stringify({
      size: registry.size(),
      warm: id ? registry.isWarm(id) : null,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

// `noServer: true` so we own the upgrade decision: only `/connect/:id` with a well-formed id is
// upgraded; every other path (and malformed ids) is rejected before the handshake completes. A
// server-attached WebSocketServer would instead upgrade EVERY path indiscriminately.
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket: Duplex, head) => {
  // Guard the whole upgrade: a throw here would otherwise crash the long-lived process.
  try {
    const boardId = connectionPath(req.url);
    if (!boardId) {
      // Malformed/unknown path: refuse the upgrade cleanly. The client sees a closed connection.
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    // Reuse the client's own sessionId (the tldraw client tags its sync messages with it and ignores
    // any other session — a server-minted id leaves the canvas stuck in `loading`). Fall back to a
    // generated id only when the client sent none (e.g. a raw probe socket in e2e).
    const sessionId = sessionIdFromUrl(req.url) ?? randomUUID();

    // Resolve the room BEFORE completing the upgrade. Creating a room cold-loads its snapshot from
    // Postgres (T2.3, AC-5.3), which is async — and `room.handleSocketConnect` is what attaches the
    // socket's `message` listener. If we upgraded first and awaited the room afterwards, the client's
    // very first frame (its `connect` request, sent the instant the socket opens) would arrive during
    // that gap with no listener attached and be DROPPED — leaving the canvas stuck in `loading`
    // forever. Awaiting the room first means `handleSocketConnect` runs synchronously inside the
    // upgrade callback, so no early frame is missed.
    registry
      .getOrCreateRoom(boardId)
      .then((room) => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          // Prevent an unhandled socket 'error' from crashing the process.
          ws.on("error", () => {});
          console.log(`[sync] connect board=${boardId} session=${sessionId}`);

          // The `ws` WebSocket satisfies tldraw's WebSocketMinimal; the room attaches its own close/
          // error/message listeners and drives session removal (which, when the last session leaves,
          // triggers the room's final persist + the registry's eviction wiring — the AC-5.1/5.2 seam).
          room.handleSocketConnect({ sessionId, socket: ws });

          ws.on("close", () => {
            console.log(`[sync] disconnect board=${boardId} session=${sessionId}`);
          });
        });
      })
      .catch((err) => {
        // Snapshot load / room creation failed: refuse the upgrade cleanly rather than leak the socket.
        console.error(`[sync] room init failed board=${boardId} session=${sessionId}`, err);
        socket.destroy();
      });
  } catch (err) {
    console.error("[sync] upgrade failed", err);
    socket.destroy();
  }
});

server.listen(PORT, () => {
  console.log(`[sync] listening on :${PORT} (healthz at /healthz, connect at /connect/:id)`);
});
