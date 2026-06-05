import { type APIRequestContext, expect, test } from "@playwright/test";

// T1.5 — the REAL gate for AC-1.5 (CONVENTIONS §5: async Server Components + HTTP status are
// Playwright-only; Vitest cannot render async RSC nor assert a response status). The board route
// (app/board/[id]/page.tsx) is a Server Component that loads metadata via Drizzle and, when the
// board is missing, calls notFound() — Next responds HTTP 404 and renders the route-scoped
// not-found.tsx 'board not found' view instead of crashing.
//
// Two distinct inputs must both yield the SAME 404 view, never a 500/crash:
//   (a) a well-formed-but-unknown 21-char nanoid (getBoard returns undefined), and
//   (b) a malformed id (fails boardIdSchema) — a human visiting a bad URL gets the not-found view,
//       NOT the API's raw 400 (the page has no JSON error body to return).
//
// DB hygiene (T1.2 rule: NEVER truncate/reset the shared dev DB): the optional delete-then-404
// regression creates a board via the API and deletes it; any id it creates is tracked and cleaned
// in afterEach, mirroring e2e/boards.spec.ts.

// A 21-char url-safe id that is structurally valid but (overwhelmingly) absent from the DB.
const UNKNOWN_WELL_FORMED_ID = "zzzzzzzzzzzzzzzzzzzzz";
// A malformed id: wrong length / not the nanoid contract, so boardIdSchema rejects it.
const MALFORMED_ID = "not-a-real-id";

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

test("AC-1.5 — /board/{unknown well-formed id} renders the 404 'board not found' view, not a crash", async ({
  page,
}) => {
  const res = await page.goto(`/board/${UNKNOWN_WELL_FORMED_ID}`);
  expect(res?.status()).toBe(404);

  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
  await expect(page.getByRole("link", { name: /boards/i })).toBeVisible();
});

test("AC-1.5 — /board/{malformed id} also renders the 404 view (no 500), not the API's 400", async ({
  page,
}) => {
  const res = await page.goto(`/board/${MALFORMED_ID}`);
  expect(res?.status()).toBe(404);

  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
  await expect(page.getByRole("link", { name: /boards/i })).toBeVisible();
});

test("AC-1.4 clause — a deleted board id subsequently renders the 404 view", async ({
  page,
  request,
}) => {
  const id = await createBoard(request, `e2e-deleteme-${Date.now()}`);

  const del = await request.delete(`/api/boards/${id}`);
  expect(del.status()).toBe(204);
  createdIds.delete(id); // already gone; nothing for afterEach to clean.

  const res = await page.goto(`/board/${id}`);
  expect(res?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
});
