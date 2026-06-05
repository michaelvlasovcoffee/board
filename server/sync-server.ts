// Board sync server — the persistent process that owns realtime canvas state.
//
// Phase 0: a minimal HTTP + WebSocket skeleton that boots on SYNC_PORT and answers /healthz,
// so `npm run dev` runs two processes and the E2E webServer can prove both come up.
// Phase 2 (ROADMAP T2.2) replaces the no-op WS handler with one TLSocketRoom per board id,
// wired to the Postgres persistence adapter. Until then this only proves liveness.
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

// Load local env when present (Node >= 20.6). In prod the host injects real env vars.
try {
  process.loadEnvFile(".env.local");
} catch {
  // no .env.local — rely on the ambient environment.
}

const PORT = Number(process.env.SYNC_PORT ?? 5858);

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

// Attach a WebSocket server. Phase 0 accepts connections but does nothing with them yet.
const wss = new WebSocketServer({ server });
wss.on("connection", (socket) => {
  // Prevent an unhandled 'error' from crashing the process during the skeleton phase.
  socket.on("error", () => {});
});

server.listen(PORT, () => {
  console.log(`[sync] listening on :${PORT} (healthz at /healthz)`);
});
