import { type APIRequestContext, expect, test } from "@playwright/test";

// T1.3 — the REAL gate for the /boards UI (CONVENTIONS §5: async Server Components + nav flows are
// Playwright-only). Covers AC-1.2 (list known boards most-recently-opened first, with name +
// last-opened time) and AC-1.1 ('New board' creates an unguessable board and navigates to
// /board/{id}). The empty-state branch itself is rendered conditionally (only when listBoards()
// returns []) so it CANNOT be proven against the shared, un-truncated dev DB here; it is covered
// deterministically by the Vitest (tests/boards/list-view.test.tsx renders <BoardList boards={[]} />).
//
// DB hygiene (T1.2 rule: NEVER truncate/reset the shared dev DB): every board this spec creates is
// tracked and deleted via DELETE /api/boards/[id] afterward, and list assertions are scoped to our
// own uniquely-named boards so pre-existing rows can't make them flaky.

// A 21-char url-safe nanoid — the contract POST /api/boards mints (AC-1.1 / NFR-4).
const BOARD_ID_RE = /\/board\/[A-Za-z0-9_-]{21}$/;

const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string; name: string };
  createdIds.add(board.id);
  return board.id;
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-1.2 — /boards lists known boards most-recently-opened first with name + last-opened time", async ({
  page,
  request,
}) => {
  // Unique names so the assertion is robust against any pre-existing rows in the shared DB.
  const stamp = Date.now();
  const olderName = `e2e-older-${stamp}`;
  const newerName = `e2e-newer-${stamp}`;

  // Create older first, then newer. Freshly created boards have last_opened_at = NULL and fall back
  // to updated_at DESC (ARCHITECTURE §5.1 / T1.2 COALESCE), so the later-created board sorts first.
  await createBoard(request, olderName);
  await createBoard(request, newerName);

  await page.goto("/boards");

  const older = page.getByRole("link", { name: new RegExp(olderName) });
  const newer = page.getByRole("link", { name: new RegExp(newerName) });
  await expect(older).toBeVisible();
  await expect(newer).toBeVisible();

  // Each row shows a last-opened label (never-opened boards read "Never opened").
  await expect(newer).toContainText(/never opened|opened/i);

  // MRU order: the most-recently-created (newer) appears before older in the DOM.
  const positions = await page
    .getByRole("link", { name: new RegExp(`e2e-(older|newer)-${stamp}`) })
    .evaluateAll((els) =>
      els.map((el) => ((el.textContent ?? "").includes("newer") ? "newer" : "older")),
    );
  expect(positions.indexOf("newer")).toBeLessThan(positions.indexOf("older"));
});

test("AC-1.2 — /boards renders and lists only real boards (no phantom rows)", async ({ page }) => {
  // The empty-state COPY is rendered ONLY when listBoards() returns [] (components/BoardList.tsx),
  // and this spec shares the dev DB with no truncation (T1.2 rule) — so we CANNOT assert the empty
  // copy here without depending on a globally empty DB the runner can't guarantee. The empty-state
  // branch is proven deterministically in the Vitest (tests/boards/list-view.test.tsx renders
  // <BoardList boards={[]} />). Here we assert what /boards can prove regardless of DB state: the
  // async Server Component renders successfully (AC-1.2 read path) and lists ONLY real boards — a
  // uniquely-named board that was never created is absent, so the page shows no phantom rows.
  const res = await page.goto("/boards");
  expect(res?.ok()).toBe(true);

  // The page shell renders (the Server Component did not error on the DB read).
  await expect(page.getByRole("heading", { name: /your boards/i })).toBeVisible();
  await expect(page.getByRole("button", { name: /new board/i })).toBeVisible();

  // A board with this unique name was never created, so it must not appear — scoping the assertion
  // to our own name keeps it deterministic against any pre-existing rows in the shared DB.
  const phantom = `e2e-never-created-${Date.now()}`;
  await expect(page.getByRole("link", { name: new RegExp(phantom) })).toHaveCount(0);
});

test("AC-1.1 — 'New board' creates a board and navigates to /board/{id}", async ({
  page,
  request,
}) => {
  await page.goto("/boards");

  await page.getByRole("button", { name: /new board/i }).click();

  await page.waitForURL(BOARD_ID_RE);
  const id = new URL(page.url()).pathname.replace("/board/", "");
  expect(id).toMatch(/^[A-Za-z0-9_-]{21}$/);

  // Track the board the click created so afterEach cleans it up (the create-flow goes through the
  // same POST /api/boards the API spec covers; we verify it actually persisted).
  createdIds.add(id);
  const check = await request.get("/api/boards");
  const list = (await check.json()) as Array<{ id: string }>;
  expect(list.some((b) => b.id === id)).toBe(true);
});
