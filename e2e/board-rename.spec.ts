import { type APIRequestContext, expect, test } from "@playwright/test";

// T5.4 — the REAL gate for the board-header rename dialog (AC-1.3 "reflect it in the board header" +
// NFR-7 keyboard a11y). The header's "Rename" button opens a keyboard-accessible modal dialog; a
// keyboard user can type a new name and submit, the PATCH persists it, and the heading reflects it
// immediately AND after a reload (durably persisted). Escape closes the dialog without renaming.
//
// DB hygiene: every board created here is deleted in afterEach.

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

test("AC-1.3 / NFR-7 — renaming via the header dialog (keyboard) persists and reflects in the heading", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const before = `e2e-hdr-before-${stamp}`;
  const after = `e2e-hdr-after-${stamp}`;
  const id = await createBoard(request, before);

  await page.goto(`/board/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: before })).toBeVisible();

  await page.getByRole("button", { name: /rename/i }).click();

  // The dialog is a proper, labelled modal (NFR-7) and focus lands in the name input.
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  const input = dialog.getByRole("textbox", { name: /board name/i });
  await expect(input).toBeFocused();

  // Drive it entirely from the keyboard: clear, type, Enter to submit the form.
  await input.fill(after);
  await input.press("Enter");

  // The heading reflects the new name immediately and the dialog closes (AC-1.3).
  await expect(page.getByRole("heading", { level: 1, name: after })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // …and it's durably persisted: a fresh load still shows the new name.
  await page.goto(`/board/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: after })).toBeVisible();
});

test("NFR-7 — Escape closes the rename dialog without renaming", async ({ page, request }) => {
  const stamp = Date.now();
  const name = `e2e-hdr-esc-${stamp}`;
  const id = await createBoard(request, name);

  await page.goto(`/board/${id}`);
  await page.getByRole("button", { name: /rename/i }).click();

  const input = page.getByRole("dialog").getByRole("textbox", { name: /board name/i });
  await input.fill("should-not-stick");
  await input.press("Escape");

  // Dialog gone, name unchanged (no PATCH happened).
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();

  // Confirm via the API that the name was not persisted.
  const res = await request.get(`/api/boards?ids=${id}`);
  const boards = (await res.json()) as Array<{ id: string; name: string }>;
  expect(boards.find((b) => b.id === id)?.name).toBe(name);
});

test("NFR-7 — focus is trapped inside the dialog and restored to the trigger on close", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const name = `e2e-hdr-trap-${stamp}`;
  const id = await createBoard(request, name);

  await page.goto(`/board/${id}`);
  const trigger = page.getByRole("button", { name: /rename/i });
  await trigger.click();

  const dialog = page.getByRole("dialog");
  const input = dialog.getByRole("textbox", { name: /board name/i });
  const cancel = dialog.getByRole("button", { name: /cancel/i });
  const save = dialog.getByRole("button", { name: /save/i });
  await expect(input).toBeFocused();

  // Tab forward through every focusable control: input → Cancel → Save, then WRAP back to the input —
  // focus must never escape the modal onto the page/canvas behind it (NFR-7 focus trap).
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(save).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();

  // Shift+Tab off the first element wraps back to the last (Save).
  await page.keyboard.press("Shift+Tab");
  await expect(save).toBeFocused();

  // Closing the dialog (Escape) restores focus to the "Rename" trigger, not document start (WCAG 2.4.3).
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});
