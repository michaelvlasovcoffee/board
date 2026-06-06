import { expect, test } from "@playwright/test";
import { WebSocket } from "ws";
import { newBoardId } from "../lib/boards/schema";

// T2.2 — the live truth for the sync server skeleton: the real ws upgrade + TLSocketRoom wiring
// that Vitest cannot exercise (happy-dom has no ws server). The pure routing/registry logic is
// unit-tested in tests/server/rooms.test.ts; here we prove the running :5858 process actually:
//   1. still answers /healthz 200 'ok' (regression guard — e2e/smoke.spec.ts depends on this too),
//   2. upgrades WS /connect/<valid id> and keeps the socket OPEN (the room accepts it),
//   3. refuses WS /connect/<malformed id> (the upgrade is rejected / the socket never opens).

const SYNC_PORT = process.env.SYNC_PORT ?? "5858";
const SYNC_WS = `ws://localhost:${SYNC_PORT}`;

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
  const res = await request.get(`http://localhost:${SYNC_PORT}/healthz`);
  expect(res.ok()).toBeTruthy();
  expect(await res.text()).toBe("ok");
});

test("WS /connect/:id with a valid board id reaches OPEN and stays connected", async () => {
  const boardId = newBoardId();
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
  const boardId = newBoardId();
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
