import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";

// T2.4 — the single-client end-to-end persistence gate (AC-5.3, AC-5.4). This is the FIRST proof that
// edits flow client → sync server → Postgres and are restored on open. <BoardCanvas> now uses the
// `useSync` store (the WebSocket store backed by the sync server), NOT tldraw's local IndexedDB, so
// the sync server is the only writer of canvas state (CONVENTIONS §7) and the durable copy lives in
// `board_snapshots`.
//
//   AC-5.3 (reload restores): edit a board, wait for the debounced persist, then CLOSE the editing page
//          and wait until the sync server has EVICTED the room (dropped its in-memory copy), so the only
//          remaining copy of the edit is the Postgres snapshot. Reopen in a FRESH browser context
//          (cleared IndexedDB / storage) and assert the shapes are present — proving the state was
//          RESTORED FROM THE PERSISTED SNAPSHOT, not served from a still-warm room or local browser cache.
//   AC-5.4 (restart/cold-load restores): edit a board, wait for the persist, then EVICT the room so the
//          sync server drops its in-memory copy and the next open must cold-load from Postgres, then
//          reopen in a fresh context and assert the shapes are present. Room eviction (close the last
//          socket → final flush → registry drops the room) is the deterministic stand-in for a process
//          restart under the shared Playwright webServer (ADR-0011): the same code path — read the
//          snapshot back out of Postgres into a brand-new room — is exercised either way.
//
// We drive the canvas through the public tldraw Editor (window.__boardEditor, exposed by onMount) and
// read shape state back, exactly like e2e/board-canvas.spec.ts — no brittle pointer math. DB hygiene:
// every board created here is deleted in afterEach (NEVER reset the shared dev DB).

const SYNC_PORT = process.env.SYNC_PORT ?? "5858";
const DEBOUNCE_MS = 1500; // server/persistence.ts SNAPSHOT_DEBOUNCE_MS — must coalesce within ~2s.

const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Open the board and wait until tldraw has mounted AND the sync store has synced (the editor is only
// published on window once <Tldraw store={syncStore}> mounts, which the component gates on
// status === 'synced-remote'). So waiting for the editor implicitly waits for the ws connect.
async function openBoard(page: Page, id: string): Promise<void> {
  await page.goto(`/board/${id}`);
  await expect(page.locator(".tl-canvas")).toBeVisible();
  await page.waitForFunction(() => window.__boardEditor !== undefined, undefined, {
    timeout: 15_000,
  });
}

const shapeCount = (page: Page): Promise<number> =>
  page.evaluate(() => window.__boardEditor?.getCurrentPageShapeIds().size ?? -1);

// Create one geo (rectangle) shape via the editor; tldraw assigns the id.
async function createRectangle(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__boardEditor?.createShape({ type: "geo", x: 120, y: 120 });
  });
}

// Whether the sync server still holds a warm room for this board (SYNC_DEBUG=1 exposes /debug/rooms).
async function roomWarm(request: APIRequestContext, boardId: string): Promise<boolean> {
  const res = await request.get(`http://localhost:${SYNC_PORT}/debug/rooms?id=${boardId}`);
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { warm: boolean }).warm;
}

// Wait until the sync server has EVICTED the room for `boardId` — i.e. dropped its in-memory copy so
// the next open must cold-load the snapshot from Postgres. Eviction is last-socket-leave driven: once
// the editing page's socket is closed, the room flushes its final snapshot and the registry drops it.
// This is the deterministic stand-in for a process restart under the shared Playwright webServer
// (AC-5.4, ADR-0011): either way the next open re-reads the row from Postgres into a brand-new room.
// Caller MUST close the page (its socket) first, or the room stays warm and this times out.
async function waitForRoomEvicted(request: APIRequestContext, boardId: string): Promise<void> {
  await expect.poll(() => roomWarm(request, boardId), { timeout: 10_000 }).toBe(false);
}

// Open a board in a brand-new context (fresh storage / no shared IndexedDB), returning the page so the
// caller can assert restored state, then close the context. Proves restoration came from the SERVER,
// not the originating browser's local cache.
async function openInFreshContext(
  browser: import("@playwright/test").Browser,
  baseURL: string,
  id: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  await openBoard(page, id);
  return { context, page };
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-5.3 — an edit persists to the server and is restored from the persisted snapshot when the board is reopened in a fresh browser", async ({
  page,
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-persist-reload-${Date.now()}`);
  await openBoard(page, id);

  // Edit: create a shape on the synced store. This change flows to the sync server, which debounces a
  // save to Postgres.
  expect(await shapeCount(page)).toBe(0);
  await createRectangle(page);
  expect(await shapeCount(page)).toBe(1);

  // Wait out the debounce so the snapshot is durably written before we tear the room down.
  await page.waitForTimeout(DEBOUNCE_MS + 1000);

  // Close the editing page so its socket leaves the room, then wait until the sync server has EVICTED
  // the room (final flush → registry drops the in-memory copy). This is the crux of AC-5.3's literal
  // requirement, "restore the last PERSISTED state": with the room gone, the server holds NO warm
  // copy, so the only surviving copy of the edit is the Postgres snapshot. Without this, the original
  // socket would keep the room warm and the fresh context would read the shape from the room's memory
  // (RoomRegistry.getOrCreateRoom returns the SAME still-warm room) — which would PASS even if the
  // save had silently failed (failed saves are logged, not thrown; ADR-0011 §5). Evicting first forces
  // the assertion's critical path through a real Postgres cold-load, so a broken save FAILS this test.
  await page.close();
  await waitForRoomEvicted(request, id);
  expect(await roomWarm(request, id)).toBe(false);

  // Reopen in a FRESH context (no shared IndexedDB): the room is re-created cold and the restored shape
  // can only have come from the server-side PERSISTED snapshot in Postgres.
  const { context, page: fresh } = await openInFreshContext(browser, baseURL ?? "/", id);
  try {
    await expect.poll(() => shapeCount(fresh)).toBe(1);
  } finally {
    await context.close();
  }
});

test("AC-5.4 — after the room is evicted (cold-load from Postgres), the persisted state is restored", async ({
  page,
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-persist-restart-${Date.now()}`);
  await openBoard(page, id);

  // Edit + wait for the debounced persist.
  await createRectangle(page);
  await createRectangle(page);
  expect(await shapeCount(page)).toBe(2);
  await page.waitForTimeout(DEBOUNCE_MS + 1000);

  // Close the page so its socket leaves the room. With no sessions left, the room flushes its final
  // snapshot and the registry evicts it — so the server holds NO in-memory copy and the next open must
  // cold-load from Postgres (the restart-equivalent path, AC-5.4). Wait until the room is truly gone.
  await page.close();
  await waitForRoomEvicted(request, id);
  expect(await roomWarm(request, id)).toBe(false);

  // Reopen in a fresh context: the room is re-created cold and must come up CONTAINING the two shapes
  // it loaded back out of Postgres.
  const { context, page: fresh } = await openInFreshContext(browser, baseURL ?? "/", id);
  try {
    await expect.poll(() => shapeCount(fresh)).toBe(2);
  } finally {
    await context.close();
  }
});
