import { expect, test } from "@playwright/test";

// Phase 0 smoke: the web app renders at "/" and the sync server's /healthz is reachable.
// Together these prove the two-process skeleton boots (the Phase 0 exit gate).
test("home page renders", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /board/i })).toBeVisible();
});

test("sync server healthz is reachable", async ({ request }) => {
  const syncPort = process.env.SYNC_PORT ?? "5858";
  const res = await request.get(`http://localhost:${syncPort}/healthz`);
  expect(res.ok()).toBeTruthy();
  expect(await res.text()).toBe("ok");
});
