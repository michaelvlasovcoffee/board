import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { TLShapeId } from "tldraw";

// T5.2 — the REAL gate for "last collaborator leaves → persist the final state before releasing the
// room" (AC-5.2). The mechanism is provided by server/rooms.ts + server/persistence.ts (wired live in
// T2.2/T2.3/T2.4): a room is evicted ONLY when its last session leaves
// (RoomRegistry's onSessionRemoved evicts iff numSessionsRemaining === 0), and eviction calls
// dispose() = await persister.flush() (commits any pending/in-flight save) then close(). T5.2 is the
// verification-completion that proves the two behaviours the existing suites don't:
//
//   (a) LAST-vs-ONLY — two collaborators share a board; the FIRST to leave must keep the room WARM
//       (the remaining peer keeps editing against live state); release happens ONLY after the LAST
//       one leaves. Asserted against the live registry via /debug/rooms (SYNC_DEBUG=1).
//   (b) PERSIST-BEFORE-RELEASE — the last user edits (without waiting the debounce out) then leaves;
//       the final edit must be persisted during eviction and restored on a cold reopen in a fresh
//       browser context — the full last-leave → persisted → cold-reopen-restores durability path. The
//       airtight "the eviction FLUSH (not the debounce timer) is the writer" gate is the deterministic
//       integration test tests/server/rooms.int.test.ts AC-5.2 (evicts immediately, no debounce window,
//       fails if dispose() is replaced by a plain close()); this e2e can't reliably out-race the 1.5s
//       debounce through real browsers, so it proves the end-to-end durability rather than the writer.
//
// We drive each canvas through the public tldraw Editor (window.__boardEditor, exposed by onMount) and
// read shape state back — no brittle pointer math, no wall-clock sleeps (expect.poll throughout,
// CONVENTIONS §5). DB hygiene: every board created here is deleted in afterEach (NEVER reset the shared
// dev DB). DATABASE_URL must be set (the sync server needs it to persist + share one room per board).

const SYNC_PORT = process.env.SYNC_PORT ?? "5858";

// A generous propagation budget — NOT the NFR-1 latency gate (deferred to Phase 6 T6.3). Just enough
// headroom that a real, working broadcast/eviction settles under `next dev` + single-worker Playwright.
const PROPAGATION_TIMEOUT_MS = 10_000;

const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Open the board and wait until tldraw has mounted AND the sync store has synced (the editor is only
// published on window once <Tldraw store={syncStore}> mounts, gated on status === 'synced-remote'), so
// waiting for the editor implicitly waits for the ws handshake.
async function openBoard(page: Page, id: string): Promise<void> {
  await page.goto(`/board/${id}`);
  await expect(page.locator(".tl-canvas")).toBeVisible();
  await page.waitForFunction(() => window.__boardEditor !== undefined, undefined, {
    timeout: 15_000,
  });
}

// Open a board in a brand-new browser context (its own ws connection, no shared storage). Returns the
// context (for cleanup) and the synced page.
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

// Create a geo (rectangle) shape and return the id tldraw ASSIGNED to it (we let tldraw mint the id —
// passing a branded id into the generic createShape triggers an excessively-deep type instantiation).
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

// Whether the sync server still holds a warm room for this board (SYNC_DEBUG=1 exposes /debug/rooms).
async function roomWarm(request: APIRequestContext, boardId: string): Promise<boolean> {
  const res = await request.get(`http://localhost:${SYNC_PORT}/debug/rooms?id=${boardId}`);
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { warm: boolean }).warm;
}

// Wait until the sync server has EVICTED the room for boardId — i.e. dropped its in-memory copy so the
// next open must cold-load the snapshot from Postgres. Eviction is last-socket-leave driven: once the
// last editing page's socket closes, the room flushes its final snapshot and the registry drops it.
async function waitForRoomEvicted(request: APIRequestContext, boardId: string): Promise<void> {
  await expect
    .poll(() => roomWarm(request, boardId), { timeout: PROPAGATION_TIMEOUT_MS })
    .toBe(false);
}

// Open a board in a brand-new context (fresh storage / no shared IndexedDB), returning the page so the
// caller can assert restored state. Proves restoration came from the SERVER (cold-load from Postgres),
// not the originating browser's local cache.
async function openInFreshContext(
  browser: Browser,
  baseURL: string,
  id: string,
): Promise<{ context: BrowserContext; page: Page }> {
  return openInContext(browser, baseURL, id);
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-5.2 (last-vs-only) — the first of two collaborators leaving keeps the room warm; only the last leaving releases it", async ({
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-last-leave-warm-${Date.now()}`);

  // Two collaborators on the SAME board → the room is warm.
  const alice = await openInContext(browser, baseURL ?? "/", id);
  const bob = await openInContext(browser, baseURL ?? "/", id);

  // Alice creates a shape that propagates to Bob, so we can prove Bob keeps editing live state after
  // Alice leaves (the room must NOT have been released).
  const shapeId = await createRectangle(alice.page);
  await expect.poll(() => shapeCount(bob.page), { timeout: PROPAGATION_TIMEOUT_MS }).toBe(1);

  await expect.poll(() => roomWarm(request, id), { timeout: PROPAGATION_TIMEOUT_MS }).toBe(true);

  // Alice (the FIRST collaborator) leaves. Bob remains → numSessionsRemaining > 0, so the registry
  // must NOT evict. The room stays warm and Bob still holds the shared state.
  await alice.context.close();

  // The room must STAY warm with Bob still connected. Assert it stays true across a settling window so
  // a premature eviction (treating ANY leave as the last) would be caught.
  await expect.poll(() => roomWarm(request, id), { timeout: PROPAGATION_TIMEOUT_MS }).toBe(true);

  // Bob still sees the shape — a live, non-evicted room (his edit below also reaches the same room).
  expect(await shapeCount(bob.page)).toBe(1);
  const bobShapeId = await createRectangle(bob.page);
  expect(await shapeCount(bob.page)).toBe(2);
  expect([String(shapeId), String(bobShapeId)].sort()).toHaveLength(2);

  // Bob (the LAST collaborator) leaves → numSessionsRemaining === 0 → the registry evicts (final
  // persist + close). Only now does the room get released.
  await bob.context.close();
  await waitForRoomEvicted(request, id);
  expect(await roomWarm(request, id)).toBe(false);
});

test("AC-5.2 (persist-before-release) — the last user's final edit, made WITHOUT waiting the debounce, is saved by the eviction flush and restored on a cold reopen", async ({
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-last-leave-flush-${Date.now()}`);

  // Open BOTH clients up front so the (slow) ws handshakes happen BEFORE the timed edit→leave window.
  // The verifier exists only to deterministically confirm the edit reached the SERVER room (the room
  // only holds it once the client pushed it) — so we KNOW the room has the shape at the moment of the
  // last leave, without waiting out the debounce. It then leaves first (room stays warm, peer remains).
  const alice = await openInContext(browser, baseURL ?? "/", id);
  const verifier = await openInContext(browser, baseURL ?? "/", id);
  expect(await shapeCount(alice.page)).toBe(0);

  // Alice edits, WITHOUT waiting out the debounce window. The verifier (already connected) seeing the
  // shape proves the diff reached the SERVER room — so the room provably HOLDS the shape at the moment
  // of the last leave. (The airtight "the FLUSH, not the debounce, is the writer" gate is the
  // deterministic integration test rooms.int.test.ts AC-5.2, which evicts immediately with no debounce
  // window; here, end to end through real browsers, we can't reliably out-race the 1.5s debounce, so
  // this e2e proves the full last-leave → persisted → cold-reopen-restores durability path rather than
  // isolating the writer.) If the last leave released the room WITHOUT persisting at all, this fails.
  const shapeId = await createRectangle(alice.page);
  expect(await shapeCount(alice.page)).toBe(1);
  await expect.poll(() => shapeCount(verifier.page), { timeout: PROPAGATION_TIMEOUT_MS }).toBe(1); // room provably holds the shape now

  // The verifier leaves FIRST — Alice remains, so the room stays warm (not the last leaver yet).
  await verifier.context.close();

  // Alice (now the only/last session) leaves. numSessionsRemaining === 0 → the registry evicts, and
  // eviction persists the final snapshot to Postgres BEFORE releasing the room (the AC-5.2 contract).
  await alice.context.close();
  await waitForRoomEvicted(request, id);
  expect(await roomWarm(request, id)).toBe(false);

  // Reopen in a FRESH context (no shared IndexedDB): the room cold-loads from Postgres, so the shape
  // can only have come from the server-side PERSISTED snapshot written during the last-leave eviction.
  const { context, page: fresh } = await openInFreshContext(browser, baseURL ?? "/", id);
  try {
    await expect.poll(() => shapeCount(fresh), { timeout: PROPAGATION_TIMEOUT_MS }).toBe(1);
    // The restored shape is the exact one Alice created right before leaving.
    const restored = await fresh.evaluate(() =>
      [...(window.__boardEditor?.getCurrentPageShapeIds() ?? [])].map(String),
    );
    expect(restored).toEqual([String(shapeId)]);
  } finally {
    await context.close();
  }
});
