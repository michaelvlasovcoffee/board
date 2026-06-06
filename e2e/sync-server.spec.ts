import { type APIRequestContext, expect, test } from "@playwright/test";
import { WebSocket } from "ws";

// T2.2 — the live truth for the sync server skeleton: the real ws upgrade + TLSocketRoom wiring
// that Vitest cannot exercise (happy-dom has no ws server). The pure routing/registry logic is
// unit-tested in tests/server/rooms.test.ts; here we prove the running :5858 process actually:
//   1. still answers /healthz 200 'ok' (regression guard — e2e/smoke.spec.ts depends on this too),
//   2. upgrades WS /connect/<valid id> and keeps the socket OPEN (the room accepts it),
//   3. refuses WS /connect/<malformed id> (the upgrade is rejected / the socket never opens).
//
// T5.1 (NFR-4): the handshake now also enforces a board-EXISTENCE gate, so a "valid id" must be a
// valid id for a board that EXISTS — these specs create the board via the web API first. The raw
// `ws` probes here send NO Origin header, which the allowlist policy permits (non-browser tooling,
// ADR-0017), so they are unaffected by the Origin gate.

const SYNC_PORT = process.env.SYNC_PORT ?? "5858";
const SYNC_WS = `ws://localhost:${SYNC_PORT}`;

const createdIds = new Set<string>();

// Create a board via the web API so it EXISTS in Postgres (the T5.1 existence gate admits it).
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

// Resolve when the socket opens; reject (with the close/error reason) when it closes or errors
// first. This distinguishes "the room accepted the upgrade" from "the server refused it".
function openOrReject(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.on("open", () => resolve());
    ws.on("error", (err) => reject(err));
    ws.on("unexpected-response", (_req, res) =>
      reject(new Error(`unexpected-response ${res.statusCode}`)),
    );
    ws.on("close", (code) => reject(new Error(`closed before open (code ${code})`)));
  });
}

// Probe the gated /debug/rooms endpoint (SYNC_DEBUG=1 in playwright.config) for one board id.
async function roomWarm(
  request: import("@playwright/test").APIRequestContext,
  boardId: string,
): Promise<boolean> {
  const res = await request.get(`http://localhost:${SYNC_PORT}/debug/rooms?id=${boardId}`);
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { warm: boolean }).warm;
}

test("sync server healthz still returns 200 'ok'", async ({ request }) => {
  // NFR-6.f — the /healthz liveness contract is unchanged by T5.3's structured logging: HTTP 200 with
  // the literal body 'ok'. e2e/smoke.spec.ts depends on this too; the body must stay 'ok' (not JSON).
  const res = await request.get(`http://localhost:${SYNC_PORT}/healthz`);
  expect(res.status()).toBe(200);
  expect(await res.text()).toBe("ok");
});

test("a GET to an unknown route returns 404 (existing behavior preserved, NFR-6.f)", async ({
  request,
}) => {
  // T5.3 regression guard: routing is unchanged — only /healthz (and the SYNC_DEBUG-gated /debug/rooms)
  // are served; every other path 404s. Structured logging must not introduce a new HTTP route.
  const res = await request.get(`http://localhost:${SYNC_PORT}/not-a-real-route`);
  expect(res.status()).toBe(404);
});

test("WS /connect/:id with a valid board id reaches OPEN and stays connected", async ({
  request,
}) => {
  const boardId = await createBoard(request, `e2e-sync-open-${Date.now()}`);
  const ws = new WebSocket(`${SYNC_WS}/connect/${boardId}`);
  try {
    await expect(openOrReject(ws)).resolves.toBeUndefined();
    expect(ws.readyState).toBe(WebSocket.OPEN);

    // Give the room a beat; the socket must NOT be closed out from under us (the room accepted it).
    await new Promise((r) => setTimeout(r, 300));
    expect(ws.readyState).toBe(WebSocket.OPEN);
  } finally {
    ws.close();
  }
});

test("the room is evicted after the last socket closes (live onSessionRemoved -> evict, AC-5.2)", async ({
  request,
}) => {
  // This is the ONLY coverage that the REAL TLSocketRoom fires onSessionRemoved with
  // numSessionsRemaining === 0 after the last socket closes. If a tldraw bump renames that field,
  // drops the callback, or changes its (room, args) arity, the registry's eviction wiring breaks
  // and THIS test fails — whereas the unit tests (which drive a hand-written callback) stay green.
  const boardId = await createBoard(request, `e2e-sync-evict-${Date.now()}`);
  const ws = new WebSocket(`${SYNC_WS}/connect/${boardId}`);
  await expect(openOrReject(ws)).resolves.toBeUndefined();

  // The single live session keeps the room warm.
  await expect.poll(() => roomWarm(request, boardId)).toBe(true);

  // Close the last (only) socket -> the real room must report numSessionsRemaining === 0 ->
  // the registry must evict. Poll (no wall-clock sleep) until the room is gone.
  ws.close();
  await expect.poll(() => roomWarm(request, boardId), { timeout: 10_000 }).toBe(false);

  // And eviction is cold: a fresh connect cold-creates the room again (it was truly dropped).
  const reconnect = new WebSocket(`${SYNC_WS}/connect/${boardId}`);
  try {
    await expect(openOrReject(reconnect)).resolves.toBeUndefined();
    await expect.poll(() => roomWarm(request, boardId)).toBe(true);
  } finally {
    reconnect.close();
  }
});

test("WS /connect/:id with a malformed board id is rejected", async () => {
  // 'too-short' fails boardIdSchema (wrong length) -> connectionPath returns null -> 400, no upgrade.
  const ws = new WebSocket(`${SYNC_WS}/connect/too-short`);
  try {
    await expect(openOrReject(ws)).rejects.toThrow();
    expect(ws.readyState).not.toBe(WebSocket.OPEN);
  } finally {
    ws.close();
  }
});

test("WS upgrade on a non-/connect path is rejected", async () => {
  const ws = new WebSocket(`${SYNC_WS}/healthz`);
  try {
    await expect(openOrReject(ws)).rejects.toThrow();
    expect(ws.readyState).not.toBe(WebSocket.OPEN);
  } finally {
    ws.close();
  }
});
