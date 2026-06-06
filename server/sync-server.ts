// Board sync server — the persistent process that owns realtime canvas state.
//
// T2.2: the HTTP + WebSocket skeleton. It answers `GET /healthz` (NFR-6 liveness) and upgrades
// `WS /connect/:id` to one TLSocketRoom per board id (lazily created + ref-counted by the
// RoomRegistry; ADR-0007). The unit-testable core — path parsing and the room lifecycle — lives in
// `server/rooms.ts`; this file is the thin process entrypoint (env load, HTTP server, ws upgrade).
//
// T5.1 (NFR-4) hardens the WS handshake: every upgrade now passes four gates — a per-IP connection
// rate limit, an Origin/same-site allowlist (WebSockets bypass the same-origin policy, so a cross-
// site page could otherwise open a `useSync` socket to a victim's board), the existing board-id
// FORMAT check, and a board-EXISTENCE check (a well-formed but nonexistent/deleted id no longer warms
// a room). Inbound frame size is bounded via the `ws` `maxPayload` option. The pure predicates live
// in `server/security.ts`; the order matters — cheap/abuse-resistant checks (rate limit, Origin)
// run BEFORE the DB round-trip (existence) so hostile traffic never reaches Postgres.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { createLogger } from "./logger";
import {
  boardExistsDefault,
  connectionPath,
  logSocketSession,
  RoomRegistry,
  sessionIdFromUrl,
} from "./rooms";
import {
  ConnectionRateLimiter,
  clientIpFromRequest,
  isOriginAllowed,
  MAX_WS_MESSAGE_BYTES,
  parseAllowedOrigins,
} from "./security";

// Load local env when present (Node >= 20.6). In prod the host injects real env vars.
try {
  process.loadEnvFile(".env.local");
} catch {
  // no .env.local — rely on the ambient environment.
}

const PORT = Number(process.env.SYNC_PORT ?? 5858);

/**
 * Coerce an unknown thrown value to the `error` log field (a message string). The logger never emits
 * an Error's stack (which can embed file paths / connection strings); an `Error` reduces to its
 * message and anything else is stringified — keeping the structured field a safe primitive.
 */
function toLogError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Opt-in test seam (default OFF). When `SYNC_DEBUG=1`, expose `GET /debug/rooms` reporting registry
// state so e2e can assert the live TLSocketRoom.onSessionRemoved -> evict path actually fires after
// the last socket closes (the AC-5.2 seam). Never enabled in production — it would leak internal
// room ids — so the route 404s unless the flag is set.
const DEBUG_ROOMS = process.env.SYNC_DEBUG === "1";

// T5.1 — handshake security config (NFR-4), all from env so deploys tune it without code changes.
// The Origin allowlist is the cross-site defense: a present-but-disallowed Origin is refused (browsers
// always send Origin on a WS handshake and a cross-site page cannot suppress it). Local dev defaults to
// the web-app origin so the live `useSync` connections from :3000 keep working out of the box.
const ALLOWED_ORIGINS = parseAllowedOrigins(process.env.ALLOWED_ORIGINS ?? "http://localhost:3000");

// Per-IP new-connection budget (sliding window). Generous by default so legitimate reconnects and the
// multi-context e2e suite (all from 127.0.0.1) never trip it; the limiter itself is unit-asserted with
// tight numbers (server/security.ts, tests). Override via env in CI / production.
const RATE_LIMIT = Number(process.env.SYNC_RATE_LIMIT ?? 120);
const RATE_LIMIT_WINDOW_MS = Number(process.env.SYNC_RATE_LIMIT_WINDOW_MS ?? 60_000);

// Trust `x-forwarded-for` for the client IP ONLY behind a known proxy (TLS termination on Railway/
// Render/Fly, ARCHITECTURE §7). OFF by default: otherwise any client could forge XFF and defeat the
// per-IP limit (ADR-0017).
const TRUST_PROXY = process.env.SYNC_TRUST_PROXY === "1";

const rateLimiter = new ConnectionRateLimiter({
  limit: RATE_LIMIT,
  windowMs: RATE_LIMIT_WINDOW_MS,
});

// Periodically drop fully-aged-out IP buckets so the limiter's Map cannot grow unbounded over the
// long-lived process's lifetime (a NFR-4 hardening gate must not itself become a memory-DoS vector
// keyed by attacker-controllable source IPs). One sweep per window is enough — an entry only becomes
// reclaimable after `windowMs`. `unref()` so this timer never keeps the process alive on shutdown.
const rateLimiterSweep = setInterval(() => {
  rateLimiter.sweep();
}, RATE_LIMIT_WINDOW_MS);
rateLimiterSweep.unref();

// T5.3 (NFR-6) — one process-wide structured logger. Every sync-server event is emitted as a single
// NDJSON record `{ ts, level, event, ...fields }` (info/debug → stdout, warn/error → stderr) so the
// connect/disconnect/persist/error classes are machine-parseable. Verbosity is gated by SYNC_LOG_LEVEL
// (default info). The logger is threaded into the registry so each room's persister logs carry boardId.
const logger = createLogger();

const registry = new RoomRegistry({ logger });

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
// `maxPayload` (T5.1, NFR-4) caps inbound WS frames: a frame larger than this is rejected and the
// socket auto-closed (1009) without crashing the process. Set well above realistic sync frames.
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE_BYTES });

// Refuse an upgrade with a one-line HTTP status response, then destroy the socket. The client sees a
// closed connection (and, for a raw `ws` client, the status code via `unexpected-response`).
function refuse(socket: Duplex, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\n\r\n`);
  socket.destroy();
}

server.on("upgrade", (req, socket: Duplex, head) => {
  // Guard the whole upgrade: a throw here would otherwise crash the long-lived process.
  try {
    // Resolve the client IP up front (for logging on every gate). This does NOT consume rate budget —
    // only `rateLimiter.tryConnect` (Gate 2) does — so an Origin-rejected attempt costs the victim's
    // IP nothing.
    const clientIp = clientIpFromRequest(req, { trustProxy: TRUST_PROXY });

    // Gate 1 — Origin allowlist (the cross-site defense; cheap, no DB). A present-but-disallowed Origin
    // is a cross-site browser page trying to open a `useSync` socket to someone else's board; refuse it
    // (403). An absent Origin is non-browser tooling (allowed per ADR-0017). Runs BEFORE the rate
    // limiter (review) so a cross-site/forged flood can't burn the per-IP budget shared by legitimate
    // same-IP collaborators — only allowed-Origin (or non-browser) attempts count toward the limit.
    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, ALLOWED_ORIGINS)) {
      logger.warn("origin_rejected", { origin: origin ?? null, ip: clientIp });
      refuse(socket, 403, "Forbidden");
      return;
    }

    // Gate 2 — per-IP rate limit: refuse a flood from one IP before the DB round-trip (existence). Runs
    // after Origin so only legitimately-originated attempts are counted; still ahead of the DB so a
    // same-origin/no-origin connection storm never reaches Postgres.
    if (!rateLimiter.tryConnect(clientIp)) {
      logger.warn("rate_limited", { ip: clientIp });
      refuse(socket, 429, "Too Many Requests");
      return;
    }

    // Gate 3 — board-id FORMAT (existing T2.2 check via boardIdSchema).
    const boardId = connectionPath(req.url);
    if (!boardId) {
      // Malformed/unknown path: refuse the upgrade cleanly. The client sees a closed connection.
      refuse(socket, 400, "Bad Request");
      return;
    }

    // Reuse the client's own sessionId (the tldraw client tags its sync messages with it and ignores
    // any other session — a server-minted id leaves the canvas stuck in `loading`). Fall back to a
    // generated id only when the client sent none (e.g. a raw probe socket in e2e).
    const sessionId = sessionIdFromUrl(req.url) ?? randomUUID();

    // Gate 4 — board EXISTENCE (T5.1): a well-formed but nonexistent/deleted id must NOT warm a room.
    // This is the one DB round-trip; it runs LAST (after the cheap gates) so abusive/cross-site
    // traffic never reaches Postgres. A failed/slow lookup refuses the upgrade cleanly (never crashes
    // the long-lived process), mirroring the room-init catch below.
    boardExistsDefault(boardId)
      .then((exists) => {
        if (!exists) {
          logger.warn("board_unknown", { boardId, ip: clientIp });
          refuse(socket, 404, "Not Found");
          return;
        }
        admit(req, socket, head, boardId, sessionId);
      })
      .catch((err) => {
        logger.error("existence_check_failed", { boardId, error: toLogError(err) });
        socket.destroy();
      });
  } catch (err) {
    logger.error("upgrade_failed", { error: toLogError(err) });
    socket.destroy();
  }
});

// Complete the upgrade for an admitted handshake: resolve the room, then hand the socket to it. This
// is the original T2.2 happy path, extracted so the gated upgrade handler stays readable.
function admit(
  req: import("node:http").IncomingMessage,
  socket: Duplex,
  head: Buffer,
  boardId: string,
  sessionId: string,
): void {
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

        // T5.3 (NFR-6): wire the connect/disconnect structured logs. The pure wiring (emit `connect`
        // now + a `close` listener that emits `disconnect`, both with { boardId, sessionId }) lives in
        // `logSocketSession` so the verify lane covers it (tests/server/rooms.test.ts) — the call-site
        // wiring of the two flagship NFR-6 events is no longer only exercised by the live e2e socket.
        logSocketSession(ws, { boardId, sessionId, logger });

        // The `ws` WebSocket satisfies tldraw's WebSocketMinimal; the room attaches its own close/
        // error/message listeners and drives session removal (which, when the last session leaves,
        // triggers the room's final persist + the registry's eviction wiring — the AC-5.1/5.2 seam).
        room.handleSocketConnect({ sessionId, socket: ws });
      });
    })
    .catch((err) => {
      // Snapshot load / room creation failed: refuse the upgrade cleanly rather than leak the socket.
      logger.error("room_init_failed", { boardId, sessionId, error: toLogError(err) });
      socket.destroy();
    });
}

server.listen(PORT, () => {
  logger.info("listening", { port: PORT });
});
