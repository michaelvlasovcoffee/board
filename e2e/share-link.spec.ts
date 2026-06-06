import { type APIRequestContext, expect, test } from "@playwright/test";

// T5.4 — the REAL gate for AC-6.2 (the capability-URL share model). The board header's "Copy link"
// control must produce a URL whose unguessable id is the only credential needed to join — i.e.
// <origin>/board/<id> — and a SECOND, fresh browser context (a "collaborator" with no prior knowledge
// of the board) must be able to open exactly that URL and land on the board (AC-6.3 admit-anyone is
// exercised here too). We read the clipboard back to assert the copied value, then drive a clean
// context to the link.
//
// DB hygiene (NEVER reset the shared dev DB): every board created here is deleted in afterEach.

const BOARD_ID_RE = /^[A-Za-z0-9_-]{21}$/;
const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-6.2 — Copy link copies <origin>/board/<id>; a fresh context can join with just that URL", async ({
  page,
  context,
  browser,
  request,
  baseURL,
}) => {
  // Clipboard read/write needs explicit grants in Chromium.
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);

  const name = `e2e-share-${Date.now()}`;
  const id = await createBoard(request, name);

  await page.goto(`/board/${id}`);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();

  await page.getByRole("button", { name: /copy link/i }).click();

  // The polite live region confirms the copy for everyone (NFR-7). The page has another status live
  // region (the canvas reconnecting announcer), so target the copy-confirmation by its text. The
  // region is visually hidden (sr-only) for screen readers, so assert its text, not its visibility.
  await expect(page.getByRole("status").filter({ hasText: /copied/i })).toHaveText(
    /board link copied/i,
  );

  // The clipboard holds exactly the capability URL — id is the only credential, nothing else.
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(`${baseURL}/board/${id}`);

  // A brand-new context (a different "user" with no known boards) opens just that URL and joins.
  const collaborator = await (await browser.newContext()).newPage();
  const res = await collaborator.goto(copied);
  expect(res?.status()).toBe(200);
  await expect(collaborator.getByRole("heading", { level: 1, name })).toBeVisible();
  // The capability URL's id is the only credential needed; the path matches the shared link.
  expect(new URL(collaborator.url()).pathname).toBe(`/board/${id}`);
  expect(id).toMatch(BOARD_ID_RE);
});
