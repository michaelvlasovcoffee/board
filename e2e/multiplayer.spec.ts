import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { TLShapeId } from "tldraw";

// T3.1 — the REAL gate for real-time multiplayer (AC-3.1, AC-3.2). Two clients open the SAME board and
// must converge on a single, conflict-free document. The merge + broadcast is provided by the sync
// server's TLSocketRoom (ADR-0007/0011): it holds the authoritative document, merges every client's
// diffs, and rebroadcasts to all sessions; RoomRegistry.getOrCreateRoom returns the SAME room per
// board id, so two sockets on one board already share state. tldraw renders a live DOM/canvas editor
// that Vitest/happy-dom cannot mount and a ws round-trip it cannot run (CONVENTIONS §5), so this
// behaviour is proven here, with two real browser contexts.
//
//   AC-3.1 (propagation): a shape created/modified by user A appears in user B's canvas when both have
//          the same board open. Asserted by polling B's editor state with a generous web-first timeout
//          (the correctness gate is "appears"; the literal <200ms latency budget is NFR-1, deferred to
//          Phase 6 T6.3 per ADR-0007/0012 — a hard 200ms assertion is CI-flaky under `next dev` +
//          single-worker Playwright).
//   AC-3.2 (convergence): concurrent edits by both users converge to ONE consistent state with no lost
//          updates and no manual conflict resolution. Asserted by having Alice and Bob each create a
//          distinct shape concurrently and polling until BOTH contexts report the SAME shape set (same
//          sorted ids), proving no lost updates; plus a sub-case where both modify the SAME shape, which
//          must converge to one identical record (server-authoritative).
//
// We drive each canvas through the public tldraw Editor (window.__boardEditor, exposed by onMount) and
// read shape state back, exactly like e2e/board-canvas.spec.ts and e2e/board-persistence.spec.ts — no
// brittle pointer math, no wall-clock sleeps (expect.poll throughout, CONVENTIONS §5). DB hygiene:
// every board created here is deleted in afterEach (NEVER reset the shared dev DB).

// A generous propagation budget. NOT the NFR-1 <200ms latency gate (deferred to Phase 6 T6.3); just
// enough headroom that a real, working broadcast settles under `next dev` + single-worker Playwright.
const PROPAGATION_TIMEOUT_MS = 10_000;

const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Open the board and wait until tldraw has mounted AND the sync store has reached synced-remote — the
// editor is only published on window once <Tldraw store={syncStore}> mounts (gated on
// status === 'synced-remote'), so waiting for the editor implicitly waits for the ws handshake. The
// SECOND context must finish its own handshake before editing, hence the generous 15s wait per page.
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

// Sorted array of the page's shape ids (as strings) — the convergence fingerprint. Two contexts that
// report the same sorted ids hold the same shape SET (no lost updates).
const sortedShapeIds = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...(window.__boardEditor?.getCurrentPageShapeIds() ?? [])].map(String).sort(),
  );

// Read one shape's x (or null) — used to prove a peer's MODIFY (move) propagated. The id crosses the
// page boundary as a plain string and is cast back to the branded id inside the browser; passing the
// branded `TLShapeId` straight into the generic `getShape` triggers an excessively-deep instantiation.
const shapeX = (page: Page, shapeId: TLShapeId): Promise<number | null> =>
  page.evaluate((sid) => {
    const id = sid as unknown as TLShapeId;
    return window.__boardEditor?.getShape(id)?.x ?? null;
  }, String(shapeId));

// Create a geo (rectangle) shape and return the id tldraw ASSIGNED to it (we let tldraw mint the id —
// passing a branded id into the generic `createShape` triggers an excessively-deep type instantiation).
// The returned id is what the test asserts propagates verbatim to the peer.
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

test("AC-3.1 — a shape Alice creates (and then moves) appears on Bob's canvas when both have the same board open", async ({
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-mp-propagate-${Date.now()}`);

  // Two independent clients on the SAME board.
  const alice = await openInContext(browser, baseURL ?? "/", id);
  const bob = await openInContext(browser, baseURL ?? "/", id);

  try {
    // Both start empty.
    expect(await shapeCount(alice.page)).toBe(0);
    expect(await shapeCount(bob.page)).toBe(0);

    // Alice CREATES a shape → it must appear on Bob's canvas (the exact id, broadcast by the room).
    const shapeId = await createRectangle(alice.page);
    await expect
      .poll(() => sortedShapeIds(bob.page), { timeout: PROPAGATION_TIMEOUT_MS })
      .toEqual([String(shapeId)]);

    // Alice MODIFIES (moves) the shape → the new x must propagate to Bob.
    await alice.page.evaluate((sid) => {
      const editor = window.__boardEditor;
      const id = sid as unknown as TLShapeId;
      const shape = editor?.getShape(id);
      if (editor && shape) {
        editor.updateShape({ id: shape.id, type: shape.type, x: shape.x + 300 });
      }
    }, String(shapeId));
    const aliceX = await shapeX(alice.page, shapeId);
    expect(aliceX).not.toBeNull();
    await expect
      .poll(() => shapeX(bob.page, shapeId), { timeout: PROPAGATION_TIMEOUT_MS })
      .toBe(aliceX);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});

test("AC-3.2 — concurrent edits by both users converge to one consistent shape set with no lost updates", async ({
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-mp-converge-${Date.now()}`);

  const alice = await openInContext(browser, baseURL ?? "/", id);
  const bob = await openInContext(browser, baseURL ?? "/", id);

  try {
    expect(await shapeCount(alice.page)).toBe(0);
    expect(await shapeCount(bob.page)).toBe(0);

    // CONCURRENT create: Alice and Bob each add a DISTINCT shape at (essentially) the same time. Fire
    // both without awaiting in between so the diffs cross on the wire.
    const [aliceShape, bobShape] = await Promise.all([
      createRectangle(alice.page),
      createRectangle(bob.page),
    ]);

    const expected = [String(aliceShape), String(bobShape)].sort();

    // BOTH contexts must converge to the SAME set of exactly two shapes — no lost update, no manual
    // conflict resolution. Poll each until it reports the full merged set (mid-flight reads may show 1).
    await expect
      .poll(() => sortedShapeIds(alice.page), { timeout: PROPAGATION_TIMEOUT_MS })
      .toEqual(expected);
    await expect
      .poll(() => sortedShapeIds(bob.page), { timeout: PROPAGATION_TIMEOUT_MS })
      .toEqual(expected);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});

test("AC-3.2 — concurrent edits to the SAME shape converge to one identical record (server-authoritative)", async ({
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-mp-same-shape-${Date.now()}`);

  const alice = await openInContext(browser, baseURL ?? "/", id);
  const bob = await openInContext(browser, baseURL ?? "/", id);

  try {
    // Seed one shared shape (created by Alice) and wait for Bob to see it, so both edit the SAME record.
    const shapeId = await createRectangle(alice.page);
    await expect
      .poll(() => sortedShapeIds(bob.page), { timeout: PROPAGATION_TIMEOUT_MS })
      .toEqual([String(shapeId)]);

    // CONCURRENT modify of the SAME shape: Alice moves x, Bob moves x to a different value, fired
    // together. The room must merge these to ONE deterministic record (no split-brain, no crash).
    await Promise.all([
      alice.page.evaluate((sid) => {
        window.__boardEditor?.updateShape({ id: sid as unknown as TLShapeId, type: "geo", x: 400 });
      }, String(shapeId)),
      bob.page.evaluate((sid) => {
        window.__boardEditor?.updateShape({ id: sid as unknown as TLShapeId, type: "geo", x: 900 });
      }, String(shapeId)),
    ]);

    // Both contexts must converge to the SAME x for that shape — a single consistent value. Poll until
    // Alice and Bob agree AND the agreed value is one of the two CONCURRENT writes (400/900), so the
    // poll can't latch early on the pre-conflict seed (120) before the conflicting edits have merged.
    await expect
      .poll(
        async () => {
          const a = await shapeX(alice.page, shapeId);
          const b = await shapeX(bob.page, shapeId);
          return a !== null && a === b && (a === 400 || a === 900) ? a : null;
        },
        { timeout: PROPAGATION_TIMEOUT_MS },
      )
      .not.toBeNull();

    const aliceFinal = await shapeX(alice.page, shapeId);
    const bobFinal = await shapeX(bob.page, shapeId);
    expect(aliceFinal).not.toBeNull();
    expect(bobFinal).toBe(aliceFinal);
    // The converged value is one of the two concurrent writes (server picked a winner, didn't invent).
    expect([400, 900]).toContain(aliceFinal);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});
