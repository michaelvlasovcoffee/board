import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

// T2.1 — the REAL gate for the single-player canvas (AC-2.1–2.3). tldraw renders a live DOM/canvas
// editor that Vitest/happy-dom cannot mount (CONVENTIONS §5), so the canvas behaviour is proven here.
//   AC-2.1  the board renders tldraw's infinite canvas + default toolbar.
//   AC-2.2  create / move / resize / delete updates the canvas immediately (local-first).
//   AC-2.3  Undo/Redo via the keyboard shortcut (⌘/Ctrl+Z, ⇧⌘/⇧Ctrl+Z) reverses/replays the user's
//           own most-recent op.
//
// To assert shape state deterministically (and avoid brittle pointer-coordinate drawing whose pixel
// math + DOM selectors drift between tldraw versions) we drive and read the canvas through the public
// tldraw Editor that <BoardCanvas> exposes on window.__boardEditor. Keyboard shortcuts (AC-2.3) are
// dispatched as REAL key events against the focused canvas, so we exercise the actual shortcut path.
//
// DB hygiene (NEVER reset the shared dev DB): every board created here is deleted in afterEach.

// tldraw's undo/redo shortcut uses the platform "mod" key: Meta on macOS, Control elsewhere.
const MOD = process.platform === "darwin" ? "Meta" : "Control";

const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Open the board and wait until tldraw has mounted and published its editor on window.
async function openBoard(page: Page, id: string): Promise<void> {
  await page.goto(`/board/${id}`);
  await expect(page.locator(".tl-canvas")).toBeVisible();
  await page.waitForFunction(() => window.__boardEditor !== undefined);
}

const shapeCount = (page: Page): Promise<number> =>
  page.evaluate(() => window.__boardEditor?.getCurrentPageShapeIds().size ?? -1);

// Create a geo (rectangle) shape via the editor; tldraw assigns the id. Returns nothing — callers
// read state back through the editor.
async function createRectangle(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__boardEditor?.createShape({ type: "geo", x: 100, y: 100 });
  });
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-2.1 — an open board renders the tldraw canvas and the default toolbar", async ({
  page,
  request,
}) => {
  const id = await createBoard(request, `e2e-canvas-${Date.now()}`);
  await openBoard(page, id);

  // The infinite canvas surface is rendered…
  await expect(page.locator(".tl-canvas")).toBeVisible();
  // …and tldraw's default tools toolbar. We target the accessible "Tools" toolbar by role+name
  // (verified against the installed tldraw 5.1 markup) rather than the `.tlui-toolbar` class, which
  // the UI also applies to several option rows (Color/Fill/Size/…).
  const tools = page.getByRole("toolbar", { name: "Tools" });
  await expect(tools).toBeVisible();

  // It is the real default toolbar: assert EVERY tool the AC enumerates — select, draw, shapes,
  // arrow, text, sticky note, eraser. `data-testid="tools.<id>"` is tldraw's stable per-tool hook.
  // The ids below were verified against the *installed* tldraw 5.1 DOM (DefaultToolbarContent + the
  // `useTools` registry keyed by tool id, `Object.fromEntries(toolsArray.map(t => [t.id, t]))`), not
  // from memory. Note: "shapes" is the geo-shape tool family and its toolbar id is `rectangle` (the
  // first geo style) — there is NO `tools.geo` testid: `tools["geo"]` is undefined in the registry,
  // so a `tools.geo` item renders null. Every id below is reachable by this same testid pattern.
  //
  // getByTestId matches in the DOM even when a narrow viewport tucks overflow tools behind
  // `tools.more-button`, so we assert *attachment* (the toolbar really contains the tool) rather than
  // visibility, which would be viewport-flaky. Visibility of the toolbar itself is asserted above.
  for (const toolId of ["select", "draw", "rectangle", "arrow", "text", "note", "eraser"]) {
    await expect(tools.getByTestId(`tools.${toolId}`)).toBeAttached();
  }

  // …and it is infinite, pannable, and zoomable (AC-2.1, ADR-0009 §3). We drive tldraw's public
  // camera API (exposed on window.__boardEditor) — no brittle wheel/pointer pixel math — to prove the
  // canvas is interactive, not merely mounted: a visible-but-zero-height collapse (the trap ADR-0009
  // §3 fixes) would render `.tl-canvas` yet leave the camera inert/degenerate.
  const camera = await page.evaluate(() => {
    const editor = window.__boardEditor;
    if (!editor) {
      return null;
    }
    const zoomBefore = editor.getZoomLevel();
    // Zoomable: zooming in raises the zoom level.
    editor.zoomIn();
    const zoomAfter = editor.getZoomLevel();
    // Pannable over an infinite surface: shift the camera far past any fixed canvas bounds and the
    // viewport's page origin follows — an infinite canvas has no edge that clamps this.
    const panBefore = editor.getViewportPageBounds().x;
    editor.setCamera({ x: editor.getCamera().x - 100_000, y: editor.getCamera().y });
    const panAfter = editor.getViewportPageBounds().x;
    return { zoomBefore, zoomAfter, panBefore, panAfter };
  });
  expect(camera).not.toBeNull();
  // Zoomable: the level strictly increased.
  expect(camera?.zoomAfter ?? 0).toBeGreaterThan(camera?.zoomBefore ?? 0);
  // Pannable + infinite: the viewport moved by the full pan (no clamping at a finite edge).
  expect(camera?.panAfter ?? 0).toBeGreaterThan(camera?.panBefore ?? 0);

  // The board header (AC-1.3 regression) still shows the board name above the canvas.
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

test("AC-2.2 — creating, moving, resizing, and deleting a shape updates the canvas immediately", async ({
  page,
  request,
}) => {
  const id = await createBoard(request, `e2e-edit-${Date.now()}`);
  await openBoard(page, id);

  // Create → count goes 0 → 1.
  expect(await shapeCount(page)).toBe(0);
  await createRectangle(page);
  expect(await shapeCount(page)).toBe(1);

  // Move → the shape's x/y change immediately.
  const moved = await page.evaluate(() => {
    const editor = window.__boardEditor;
    if (!editor) {
      return null;
    }
    const shape = editor.getCurrentPageShapes()[0];
    if (!shape) {
      return null;
    }
    editor.updateShape({ id: shape.id, type: shape.type, x: shape.x + 250, y: shape.y + 75 });
    const after = editor.getShape(shape.id);
    return { beforeX: shape.x, afterX: after?.x ?? null };
  });
  expect(moved?.afterX).toBe((moved?.beforeX ?? 0) + 250);

  // Resize → the geo shape's width prop changes immediately. Narrow to the geo shape so its `props`
  // (which carries `w`) typecheck against updateShape's per-type partial (no `any`).
  const resized = await page.evaluate(() => {
    const editor = window.__boardEditor;
    if (!editor) {
      return null;
    }
    const shape = editor.getCurrentPageShapes()[0];
    if (!shape || shape.type !== "geo") {
      return null;
    }
    const before = (shape.props as { w: number }).w;
    editor.updateShape({ id: shape.id, type: "geo", props: { w: before + 120 } });
    const after = editor.getShape(shape.id);
    return { before, after: ((after?.props as { w?: number }).w ?? 0) as number };
  });
  expect(resized?.after).toBe((resized?.before ?? 0) + 120);

  // Delete → count goes 1 → 0.
  await page.evaluate(() => {
    const editor = window.__boardEditor;
    const shape = editor?.getCurrentPageShapes()[0];
    if (editor && shape) {
      editor.deleteShape(shape.id);
    }
  });
  expect(await shapeCount(page)).toBe(0);
});

test("AC-2.2 (user input) — drawing with the toolbar + pointer, nudging with the keyboard, and deleting all update the canvas", async ({
  page,
  request,
}) => {
  // The programmatic test above pins create/move/resize/delete via the editor API; this one proves the
  // SAME AC through the real USER-FACING input path (AC-2.2 says "WHEN a user creates… moves… deletes"):
  // pick a tool from the toolbar, draw with the pointer, nudge + delete with the keyboard.
  const id = await createBoard(request, `e2e-user-edit-${Date.now()}`);
  await openBoard(page, id);
  expect(await shapeCount(page)).toBe(0);

  const canvas = page.locator(".tl-canvas");
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error("canvas has no bounding box");
  }

  // CREATE: select the rectangle tool from the real toolbar, then drag on the canvas to draw it.
  await page.getByTestId("tools.rectangle").click();
  const startX = box.x + box.width / 2 - 60;
  const startY = box.y + box.height / 2 - 40;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 120, startY + 80, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => shapeCount(page)).toBe(1);

  // tldraw selects the just-drawn shape. MOVE it with the keyboard (arrow keys nudge the selection).
  const beforeX = await page.evaluate(
    () => window.__boardEditor?.getCurrentPageShapes()[0]?.x ?? null,
  );
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("ArrowRight");
  }
  await expect
    .poll(() => page.evaluate(() => window.__boardEditor?.getCurrentPageShapes()[0]?.x ?? null))
    .not.toBe(beforeX);

  // DELETE the selected shape with the keyboard → the canvas updates immediately.
  await page.keyboard.press("Delete");
  await expect.poll(() => shapeCount(page)).toBe(0);
});

test("AC-2.3 — Undo/Redo keyboard shortcuts reverse and replay the user's own last canvas op", async ({
  page,
  request,
}) => {
  const id = await createBoard(request, `e2e-undo-${Date.now()}`);
  await openBoard(page, id);

  // A discrete, undoable history entry: mark a stopping point, then create one shape.
  await page.evaluate(() => {
    window.__boardEditor?.markHistoryStoppingPoint();
    window.__boardEditor?.createShape({ type: "geo", x: 150, y: 150 });
  });
  expect(await shapeCount(page)).toBe(1);

  // Focus the canvas so the shortcut routes to tldraw. Click its CENTRE — the corners are covered by
  // tldraw's floating menu/toolbar UI which would intercept the click.
  const canvas = page.locator(".tl-canvas");
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: (box?.width ?? 200) / 2, y: (box?.height ?? 200) / 2 } });

  // Undo (⌘/Ctrl+Z) → the shape is removed.
  await page.keyboard.press(`${MOD}+z`);
  await expect.poll(() => shapeCount(page)).toBe(0);

  // Redo (⇧⌘/⇧Ctrl+Z) → the shape comes back.
  await page.keyboard.press(`${MOD}+Shift+z`);
  await expect.poll(() => shapeCount(page)).toBe(1);
});
