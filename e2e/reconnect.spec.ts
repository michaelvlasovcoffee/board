import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { TLShapeId } from "tldraw";

// T3.2 — the REAL gate for reconnect + status (AC-3.3, AC-3.4). When a client's WebSocket drops, the
// system must auto-reconnect and reconcile WITHOUT losing the user's un-acknowledged local changes
// (AC-3.3), and it must surface a visible "reconnecting" status while disconnected, clearing it on
// successful resync (AC-3.4).
//
// AC-3.3's auto-reconnect + local-change buffering + resync are provided by tldraw's TLSyncClient inside
// useSync (ADR-0013) — there is no app/server code for that half, so this task PROVES the library
// behaviour. The only new app code is the AC-3.4 "reconnecting" badge in <BoardCanvas>, driven by the
// store's connectionStatus. Both halves are realtime + ws, which Vitest/happy-dom cannot exercise
// (CONVENTIONS §5), so they live here, with real browser contexts.
//
// We force a WS drop with `context.setOffline(true)` and restore it with `setOffline(false)` — this cuts
// ALL network for that context (fine for a single-context drop). We drive each canvas through the public
// tldraw Editor (window.__boardEditor) and read shape state back, like the other e2e specs — no brittle
// pointer math, no wall-clock sleeps (expect.poll throughout). DB hygiene: every board created here is
// deleted in afterEach (NEVER reset the shared dev DB); DATABASE_URL is required (shared room + persist).

// Generous web-first budgets: tldraw's auto-reconnect uses internal backoff, so the badge and the
// post-reconnect resync can take seconds under `next dev` + single-worker Playwright. We assert
// CORRECTNESS (status appears/clears; the edit survives and propagates), never a latency bound — the
// literal <200ms NFR-1 is deferred to Phase 6 T6.3 (ADR-0012).
const RECONNECT_TIMEOUT_MS = 20_000;
const DEBOUNCE_MS = 1500; // server/persistence.ts SNAPSHOT_DEBOUNCE_MS — coalesces within ~2s.

const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Open the board and wait until tldraw has mounted AND the sync store has reached synced-remote — the
// editor is only published on window once <Tldraw store={syncStore}> mounts, so waiting for the editor
// implicitly waits for the ws handshake (and thus for the reconnecting badge to have CLEARED on first
// sync). A SECOND context must finish its own handshake before editing, hence the generous wait.
async function openBoard(page: Page, id: string): Promise<void> {
  await page.goto(`/board/${id}`);
  await expect(page.locator(".tl-canvas")).toBeVisible();
  await page.waitForFunction(() => window.__boardEditor !== undefined, undefined, {
    timeout: 15_000,
  });
}

async function openInContext(
  browser: Browser,
  baseURL: string,
  id: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  await openBoard(page, id);
  return { context, page };
}

const shapeCount = (page: Page): Promise<number> =>
  page.evaluate(() => window.__boardEditor?.getCurrentPageShapeIds().size ?? -1);

const sortedShapeIds = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...(window.__boardEditor?.getCurrentPageShapeIds() ?? [])].map(String).sort(),
  );

// The reconnecting badge surfaced by <BoardCanvas> (data-testid="reconnecting-status"). Visible while
// the store is connecting/offline, hidden when synced+online.
const reconnectingStatus = (page: Page) => page.getByTestId("reconnecting-status");

// Create a geo (rectangle) shape and return the id tldraw ASSIGNED to it. Works while OFFLINE: the edit
// lands in the local store and is buffered by the TLSyncClient until reconnect (AC-3.3).
async function createRectangle(page: Page): Promise<TLShapeId> {
  return page.evaluate(() => {
    const editor = window.__boardEditor;
    if (!editor) throw new Error("editor not ready");
    const before = new Set(editor.getCurrentPageShapeIds());
    editor.createShape({ type: "geo", x: 120, y: 120 });
    const created = [...editor.getCurrentPageShapeIds()].find((sid) => !before.has(sid));
    if (!created) throw new Error("createShape did not add a shape");
    return created;
  });
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-3.4 — a dropped connection surfaces a visible 'reconnecting' status that clears on resync", async ({
  page,
  request,
}) => {
  const id = await createBoard(request, `e2e-reconnect-status-${Date.now()}`);
  await openBoard(page, id);

  // Synced + online: no reconnecting status.
  await expect(reconnectingStatus(page)).toBeHidden();

  // Drop the WebSocket (cut this context's network). The store flips to offline while tldraw
  // auto-reconnects → the badge must become visible.
  await page.context().setOffline(true);
  await expect(reconnectingStatus(page)).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });

  // Restore connectivity. tldraw reconnects and resyncs → the badge must clear.
  await page.context().setOffline(false);
  await expect(reconnectingStatus(page)).toBeHidden({ timeout: RECONNECT_TIMEOUT_MS });
});

test("AC-3.3 — an edit made WHILE offline survives reconnect and is persisted to the server (buffered, not lost)", async ({
  page,
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-reconnect-buffer-${Date.now()}`);
  await openBoard(page, id);
  expect(await shapeCount(page)).toBe(0);

  // Drop the connection, THEN make a local edit — the TLSyncClient buffers it until reconnect.
  await page.context().setOffline(true);
  await expect(reconnectingStatus(page)).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });
  const shapeId = await createRectangle(page);
  // The edit is present locally even while offline.
  expect(await shapeCount(page)).toBe(1);

  // Restore connectivity: tldraw reconnects, rebases the buffered change on the server's state, and
  // pushes it. The badge clears and the shape is still present locally.
  await page.context().setOffline(false);
  await expect(reconnectingStatus(page)).toBeHidden({ timeout: RECONNECT_TIMEOUT_MS });
  await expect.poll(() => sortedShapeIds(page)).toEqual([String(shapeId)]);

  // Prove the buffered edit was FLUSHED to the server (not just kept locally): wait the debounce, close
  // this page, and reopen in a FRESH context (no shared storage). The shape can only be restored from
  // the server-side persisted snapshot — so its presence proves the buffered offline edit reached the
  // server on reconnect and was persisted.
  await page.waitForTimeout(DEBOUNCE_MS + 1000);
  await page.close();

  const context = await browser.newContext({ baseURL: baseURL ?? "/" });
  try {
    const fresh = await context.newPage();
    await openBoard(fresh, id);
    await expect
      .poll(() => sortedShapeIds(fresh), { timeout: RECONNECT_TIMEOUT_MS })
      .toEqual([String(shapeId)]);
  } finally {
    await context.close();
  }
});

test("AC-3.3 — across a peer's disconnect, both contexts reconcile with no lost updates", async ({
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-reconnect-reconcile-${Date.now()}`);

  const alice = await openInContext(browser, baseURL ?? "/", id);
  const bob = await openInContext(browser, baseURL ?? "/", id);

  try {
    expect(await shapeCount(alice.page)).toBe(0);
    expect(await shapeCount(bob.page)).toBe(0);

    // Drop ONLY Alice's connection. Keep Bob online so his edit and the API cleanup still work.
    await alice.context.setOffline(true);
    await expect(reconnectingStatus(alice.page)).toBeVisible({ timeout: RECONNECT_TIMEOUT_MS });

    // Alice edits offline (buffered); Bob edits online (reaches the room immediately). Distinct shapes.
    const aliceShape = await createRectangle(alice.page);
    const bobShape = await createRectangle(bob.page);
    const expected = [String(aliceShape), String(bobShape)].sort();

    // Restore Alice. Her buffered edit rebases on the server's state (which now includes Bob's shape)
    // and is pushed; both contexts must converge to the SAME 2-element set — Alice's edit was not lost.
    await alice.context.setOffline(false);
    await expect(reconnectingStatus(alice.page)).toBeHidden({ timeout: RECONNECT_TIMEOUT_MS });

    await expect
      .poll(() => sortedShapeIds(alice.page), { timeout: RECONNECT_TIMEOUT_MS })
      .toEqual(expected);
    await expect
      .poll(() => sortedShapeIds(bob.page), { timeout: RECONNECT_TIMEOUT_MS })
      .toEqual(expected);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});
