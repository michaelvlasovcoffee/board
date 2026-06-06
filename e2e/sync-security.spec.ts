import { type APIRequestContext, expect, test } from "@playwright/test";
import { WebSocket } from "ws";
import { newBoardId } from "../lib/boards/schema";
import { MAX_WS_MESSAGE_BYTES } from "../server/security";

// T5.1 — the live truth for the hardened sync handshake (NFR-4). The pure predicates (Origin
// allowlist, per-IP rate limiter, size bounds, IP extraction) are unit-tested in
// tests/server/security.test.ts; here we prove the running :5858 process actually enforces them at
// the real WS `/connect` upgrade — the gates that Vitest/happy-dom cannot exercise (CONVENTIONS §5):
//   A. board EXISTENCE — a well-formed but nonexistent id is refused (404), and the room never warms;
//   B. Origin allowlist — a disallowed Origin is refused (403) while an allowed Origin reaches OPEN;
//   C. per-IP rate limit — past the budget, excess handshakes from one IP are refused;
//   D. inbound message-size bound — an open socket that sends a frame over MAX_WS_MESSAGE_BYTES is
//      closed by the server (1009) without crashing the long-lived process.
// DB hygiene: every board created here is deleted in afterEach (NEVER reset the shared dev DB).

const SYNC_PORT = process.env.SYNC_PORT ?? "5858";
const SYNC_WS = `ws://localhost:${SYNC_PORT}`;
// The allowed Origin the e2e webServer configures (playwright.config.ts ALLOWED_ORIGINS).
const ALLOWED_ORIGIN = "http://localhost:3000";
// The per-IP budget + window the e2e sync server is started with (playwright.config.ts). The webServer
// env is NOT visible to this test process, so we mirror the configured values here; the rate-limit test
// drives past the budget then drains the window so it does not starve adjacent specs (all share
// 127.0.0.1). Keep in sync with playwright.config.ts.
const RATE_LIMIT = 30;
const RATE_LIMIT_WINDOW_MS = 1000;

const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

// Resolve `true` when the socket opens; `false` when it is refused (closed / unexpected-response /
// error) before opening. Mirrors the openOrReject() helper in e2e/sync-server.spec.ts but never
// throws, so a test can assert the boolean outcome of a handshake directly.
function openOutcome(ws: WebSocket): Promise<boolean> {
  return new Promise((resolve) => {
    ws.on("open", () => resolve(true));
    ws.on("error", () => resolve(false));
    ws.on("unexpected-response", () => resolve(false));
    ws.on("close", () => resolve(false));
  });
}

// Probe the gated /debug/rooms endpoint (SYNC_DEBUG=1 in playwright.config) for one board id.
async function roomWarm(request: APIRequestContext, boardId: string): Promise<boolean> {
  const res = await request.get(`http://localhost:${SYNC_PORT}/debug/rooms?id=${boardId}`);
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { warm: boolean }).warm;
}

// Read the WS status code `ws` attaches to an oversized-frame error via a non-registered
// `Symbol(status-code)` property (e.g. 1009 for "message too big"). Returns null when absent.
function wsStatusCode(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const sym = Object.getOwnPropertySymbols(err).find((s) => s.description === "status-code");
  const code = sym ? (err as Record<symbol, unknown>)[sym] : undefined;
  return typeof code === "number" ? code : null;
}

// Resolve once the socket settles after `open`, with the WS status code that ended it. `ws` surfaces a
// server-side maxPayload rejection in one of two shapes depending on timing: a `close` frame carrying
// the code, OR an `error` whose attached `Symbol(status-code)` is the same code (the receiver may trip
// first). We normalise both to the numeric code so the test asserts 1009 either way; `null` only when
// neither carries a code.
function refusalCodeAfterOpen(ws: WebSocket): Promise<number | null> {
  return new Promise((resolve) => {
    ws.on("close", (code) => resolve(code));
    ws.on("error", (err: unknown) => resolve(wsStatusCode(err)));
  });
}

test.describe("T5.1 — sync handshake security (NFR-4)", () => {
  test("A: a valid id for a NONEXISTENT board is refused and never warms a room", async ({
    request,
  }) => {
    // A well-formed id that was never created (so it does NOT exist in Postgres). The existence gate
    // must refuse the upgrade — and crucially must NOT spin up a room for it.
    const ghostId = newBoardId();
    const ws = new WebSocket(`${SYNC_WS}/connect/${ghostId}`, { origin: ALLOWED_ORIGIN });
    try {
      await expect(openOutcome(ws)).resolves.toBe(false);
      expect(ws.readyState).not.toBe(WebSocket.OPEN);
    } finally {
      ws.close();
    }

    // No room was created for the ghost id (the gate ran BEFORE getOrCreateRoom).
    expect(await roomWarm(request, ghostId)).toBe(false);
  });

  test("A: a valid id for an EXISTING board reaches OPEN (non-regression)", async ({ request }) => {
    const id = await createBoard(request, `e2e-sec-exists-${Date.now()}`);
    const ws = new WebSocket(`${SYNC_WS}/connect/${id}`, { origin: ALLOWED_ORIGIN });
    try {
      await expect(openOutcome(ws)).resolves.toBe(true);
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      ws.close();
    }
  });

  test("B: a disallowed Origin is refused; the allowed Origin reaches OPEN", async ({
    request,
  }) => {
    const id = await createBoard(request, `e2e-sec-origin-${Date.now()}`);

    // A cross-site browser page's Origin is present-but-disallowed -> refused (403), even though the
    // board exists and the id is well-formed (the Origin gate runs before existence).
    const cross = new WebSocket(`${SYNC_WS}/connect/${id}`, { origin: "https://evil.example.com" });
    try {
      await expect(openOutcome(cross)).resolves.toBe(false);
      expect(cross.readyState).not.toBe(WebSocket.OPEN);
    } finally {
      cross.close();
    }

    // The same handshake from the allowed Origin reaches OPEN.
    const ok = new WebSocket(`${SYNC_WS}/connect/${id}`, { origin: ALLOWED_ORIGIN });
    try {
      await expect(openOutcome(ok)).resolves.toBe(true);
      expect(ok.readyState).toBe(WebSocket.OPEN);
    } finally {
      ok.close();
    }
  });

  test("C: past the per-IP budget, excess handshakes are refused while a connection under budget succeeds", async ({
    request,
  }) => {
    // Drive PAST the configured per-IP budget from this one test client (all on 127.0.0.1). The
    // webServer sets a LOW, SHORT-window SYNC_RATE_LIMIT for the suite (playwright.config.ts) so the
    // limit is reachable in one burst. We open ALL handshakes CONCURRENTLY (not sequentially): the
    // limiter counts hits within the sliding window, so the burst must land together — opening them
    // one-by-one could let the window slide between connects and never trip the limit.
    const burst = RATE_LIMIT + 10;
    const id = await createBoard(request, `e2e-sec-rate-${Date.now()}`);

    const sockets = Array.from(
      { length: burst },
      () => new WebSocket(`${SYNC_WS}/connect/${id}`, { origin: ALLOWED_ORIGIN }),
    );
    try {
      const outcomes = await Promise.all(sockets.map(openOutcome));
      // At least one handshake beyond the budget was refused (the limiter fired) ...
      expect(outcomes.filter((ok) => ok === false).length).toBeGreaterThan(0);
      // ... while connections under budget still succeeded — legitimate traffic is served.
      expect(outcomes.filter((ok) => ok === true).length).toBeGreaterThan(0);
    } finally {
      for (const ws of sockets) ws.close();
      // Drain the sliding window so this burst does not starve the next spec's connects (every e2e
      // client shares 127.0.0.1). NOT a timing assertion — just letting the per-IP budget refill.
      await new Promise((r) => setTimeout(r, RATE_LIMIT_WINDOW_MS + 250));
    }
  });

  test("D: an inbound frame over MAX_WS_MESSAGE_BYTES is closed (1009) without crashing the server", async ({
    request,
  }) => {
    // The 'message' half of NFR-4 / ADR-0017 §3: the `ws` server's `maxPayload` (MAX_WS_MESSAGE_BYTES)
    // bounds inbound frames. Unlike the other three gates there is no app code to unit-test (it is a
    // library option), so this is its ONLY live truth: if a future change drops `maxPayload`, the OTHER
    // gates stay green and this one turns red.
    const id = await createBoard(request, `e2e-sec-maxpayload-${Date.now()}`);

    // Open a legitimate socket (existing board + allowed Origin) so we get PAST every other gate; the
    // size bound is enforced on inbound frames AFTER the handshake, not at connect time.
    const ws = new WebSocket(`${SYNC_WS}/connect/${id}`, { origin: ALLOWED_ORIGIN });
    try {
      await expect(openOutcome(ws)).resolves.toBe(true);
      expect(ws.readyState).toBe(WebSocket.OPEN);

      // Send a single frame one byte over the cap. The server's `ws` receiver rejects it and ends the
      // socket with the protocol's "message too big" code (1009), surfaced via close OR error (see
      // refusalCodeAfterOpen). The frame is allocated but never receivable as a normal message.
      const settled = refusalCodeAfterOpen(ws);
      ws.send(Buffer.alloc(MAX_WS_MESSAGE_BYTES + 1));

      // The oversized frame must be refused with 1009, and the socket must NOT stay open. This is the
      // ONLY live truth for the maxPayload bound — if it were dropped (reverting to the `ws` 100 MiB
      // default), this assertion turns red while the other gates stay green.
      await expect(settled).resolves.toBe(1009);
      expect(ws.readyState).not.toBe(WebSocket.OPEN);
    } finally {
      ws.close();
    }

    // The long-lived process must survive an oversized frame: /healthz still answers (no crash), and a
    // fresh legitimate handshake to the same board still reaches OPEN.
    const health = await request.get(`http://localhost:${SYNC_PORT}/healthz`);
    expect(health.ok()).toBeTruthy();

    const after = new WebSocket(`${SYNC_WS}/connect/${id}`, { origin: ALLOWED_ORIGIN });
    try {
      await expect(openOutcome(after)).resolves.toBe(true);
      expect(after.readyState).toBe(WebSocket.OPEN);
    } finally {
      after.close();
    }
  });
});
