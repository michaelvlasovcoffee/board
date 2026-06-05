import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

// T1.3 — the REAL gate for the /boards UI (CONVENTIONS §5: client data-fetching + nav flows are
// Playwright-only). The list is SCOPED to this browser's known board ids (capability-URL model,
// ADR-0008), so these tests seed/relying-on localStorage rather than a global directory. Covers:
//   AC-1.1  New board → create + navigate to /board/{id}, then it appears in MY list.
//   AC-1.2  /boards lists ONLY my known boards, most-recently-(created/opened) first — a board I
//           don't know about is NOT shown (capability isolation: the global-leak fix).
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

test("AC-1.2 — /boards lists ONLY my known boards, most-recent first; unknown boards are hidden", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const olderName = `e2e-older-${stamp}`;
  const newerName = `e2e-newer-${stamp}`;
  const secretName = `e2e-secret-${stamp}`;

  // Older created first, newer second (newer has the later created_at → sorts first as the MRU
  // fallback). `secret` exists in the DB but is NOT in my known list.
  const olderId = await createBoard(request, olderName);
  const newerId = await createBoard(request, newerName);
  await createBoard(request, secretName); // exists, but I don't know it

  await seedKnownAndOpen(page, [newerId, olderId]);

  const older = page.getByRole("link", { name: new RegExp(olderName) });
  const newer = page.getByRole("link", { name: new RegExp(newerName) });
  await expect(newer).toBeVisible(); // waits for the client fetch+render
  await expect(older).toBeVisible();
  await expect(newer).toContainText(/never opened|opened/i);

  // Capability isolation (the global-leak fix): a board I don't know about must NOT appear, even
  // though it exists in the same table.
  await expect(page.getByRole("link", { name: new RegExp(secretName) })).toHaveCount(0);

  // MRU order: most-recently-created (newer) appears before older.
  const positions = await page
    .getByRole("link", { name: new RegExp(`e2e-(older|newer)-${stamp}`) })
    .evaluateAll((els) => els.map((el) => ((el.textContent ?? "").includes("newer") ? "n" : "o")));
  expect(positions.indexOf("n")).toBeLessThan(positions.indexOf("o"));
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
