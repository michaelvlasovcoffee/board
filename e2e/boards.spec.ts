import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

// T1.3 — the REAL gate for the /boards UI (CONVENTIONS §5: client data-fetching + nav flows are
// Playwright-only). The list is SCOPED to this browser's known board ids (capability-URL model,
// ADR-0008), so these tests seed/relying-on localStorage rather than a global directory. Covers:
//   AC-1.1  New board → create + navigate to /board/{id}, then it appears in MY list.
//   AC-1.2  /boards lists ONLY my known boards, most-recently-OPENED first (with a real last-opened
//           time) — a board I don't know about is NOT shown (capability isolation: the global-leak fix).
//   AC-1.3  Rename via the list UI persists and is reflected.
//   AC-1.4  Delete via the list UI removes the row AND the board (subsequent visit → 404).
//
// DB hygiene (NEVER truncate/reset the shared dev DB): every board created here is deleted via
// DELETE /api/boards/[id] afterward; assertions are scoped to uniquely-named boards.

const KNOWN_KEY = "board:known:v1"; // mirrors lib/boards/known.ts KNOWN_STORAGE_KEY
const BOARD_ID_RE = /\/board\/[A-Za-z0-9_-]{21}$/;

const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Seed THIS browser's known-board list, then land on /boards. localStorage is set once on the app
// origin and persists across same-origin navigations, so the app can still mutate it (e.g. delete).
async function seedKnownAndOpen(page: Page, ids: string[]): Promise<void> {
  await page.goto("/");
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
    KNOWN_KEY,
    JSON.stringify(ids),
  ] as const);
  await page.goto("/boards");
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-1.2 — /boards lists known boards most-recently-OPENED first with a last-opened time; unknown boards hidden", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const nameA = `e2e-a-${stamp}`;
  const nameB = `e2e-b-${stamp}`;
  const secretName = `e2e-secret-${stamp}`;
  const idA = await createBoard(request, nameA);
  const idB = await createBoard(request, nameB);
  await createBoard(request, secretName); // exists in the DB, but I never open/know it

  // Opening a board writes last_opened_at AND records it as known (RegisterKnownBoard). Open A, then
  // B — so B is the most-recently-opened.
  await page.goto(`/board/${idA}`);
  await expect(page.getByRole("heading", { name: nameA })).toBeVisible();
  await page.goto(`/board/${idB}`);
  await expect(page.getByRole("heading", { name: nameB })).toBeVisible();

  // The order returned by evaluateAll is DOM order (topmost first). "b" = B's row, "a" = A's row.
  const orderOf = () =>
    page
      .getByRole("link", { name: new RegExp(`e2e-(a|b)-${stamp}`) })
      .evaluateAll(
        (els, bName) => els.map((el) => ((el.textContent ?? "").includes(bName) ? "b" : "a")),
        nameB,
      );

  await page.goto("/boards");
  const a = page.getByRole("link", { name: new RegExp(nameA) });
  const b = page.getByRole("link", { name: new RegExp(nameB) });
  await expect(b).toBeVisible();
  await expect(a).toBeVisible();

  // An opened board shows a REAL "Opened …" time, not "Never opened" (AC-1.2 "with last-opened time").
  await expect(b).toContainText(/opened/i);
  await expect(b).not.toContainText(/never opened/i);

  // Capability isolation: a board I never opened/know is absent even though it exists in the table.
  await expect(page.getByRole("link", { name: new RegExp(secretName) })).toHaveCount(0);

  // Most-recently-opened first: B (opened last) is the topmost row.
  expect((await orderOf())[0]).toBe("b");

  // Re-open A → it becomes most-recently-opened and floats to the top (true open-time order).
  await page.goto(`/board/${idA}`);
  await page.goto("/boards");
  await expect(page.getByRole("link", { name: new RegExp(nameA) })).toBeVisible();
  expect((await orderOf())[0]).toBe("a");
});

test("AC-1.1 — 'New board' creates a board, navigates to /board/{id}, and it then appears in my list", async ({
  page,
}) => {
  await page.goto("/boards");
  // Fresh context → no known boards → empty state.
  await expect(page.getByTestId("boards-empty")).toBeVisible();

  await page.getByRole("button", { name: /new board/i }).click();

  await page.waitForURL(BOARD_ID_RE);
  const id = new URL(page.url()).pathname.replace("/board/", "");
  expect(id).toMatch(/^[A-Za-z0-9_-]{21}$/);
  createdIds.add(id);

  // Returning to /boards, the just-created board is now one of MY known boards (linked by its id).
  await page.goto("/boards");
  const link = page.getByRole("link", { name: /Untitled board/i });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", `/board/${id}`);
});

test("AC-1.3 — renaming a board from the list persists and is reflected", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const before = `e2e-before-${stamp}`;
  const after = `e2e-after-${stamp}`;
  const id = await createBoard(request, before);

  await seedKnownAndOpen(page, [id]);
  await expect(page.getByRole("link", { name: new RegExp(before) })).toBeVisible();

  await page.getByTestId("rename-button").click();
  const input = page.getByTestId("rename-input");
  await input.fill(after);
  await page.getByTestId("rename-save").click();

  // Reflected immediately in the list…
  await expect(page.getByRole("link", { name: new RegExp(after) })).toBeVisible();
  await expect(page.getByRole("link", { name: new RegExp(before) })).toHaveCount(0);

  // …and persisted: a fresh load still shows the new name.
  await page.goto("/boards");
  await expect(page.getByRole("link", { name: new RegExp(after) })).toBeVisible();

  // …and reflected in the board header too (AC-1.3 "reflect it in the board list and the board header").
  await page.goto(`/board/${id}`);
  await expect(page.getByRole("heading", { name: after })).toBeVisible();
});

test("AC-1.4 — deleting a board from the list removes it and the board returns 404 afterward", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const name = `e2e-doomed-${stamp}`;
  const id = await createBoard(request, name);

  await seedKnownAndOpen(page, [id]);
  await expect(page.getByRole("link", { name: new RegExp(name) })).toBeVisible();

  // Two-step inline confirm, then delete.
  await page.getByTestId("delete-button").click();
  await page.getByTestId("delete-confirm").click();

  // Gone from my list…
  await expect(page.getByRole("link", { name: new RegExp(name) })).toHaveCount(0);

  // …and the board itself is gone: a later visit renders the 404 view (AC-1.4).
  const res = await page.goto(`/board/${id}`);
  expect(res?.status()).toBe(404);
  await expect(page.getByText(/board not found/i)).toBeVisible();
});
