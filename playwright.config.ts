import { defineConfig, devices } from "@playwright/test";

// Playwright drives the heavy tests: realtime multiplayer (two browser contexts), presence,
// persistence, and async Server Components — the things Vitest cannot cover (CONVENTIONS §5).
// The webServer array boots BOTH processes the architecture requires: the Next.js web app
// (:3000) and the persistent tldraw sync server (:5858).
const WEB_PORT = Number(process.env.PORT ?? 3000);
const SYNC_PORT = Number(process.env.SYNC_PORT ?? 5858);
const BASE_URL = `http://localhost:${WEB_PORT}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // The realtime/multiplayer suite (two browser contexts over a live WS under `next dev`, single
  // worker) has inherent timing variance — a propagation poll can rarely exceed budget on a busy
  // machine / on-demand recompile. Retries absorb that transient without masking real failures: every
  // assertion is a real correctness check, so a genuinely broken test fails ALL attempts. 1 locally,
  // 2 in CI.
  retries: process.env.CI ? 2 : 1,
  workers: 1,
  reporter: process.env.CI ? "list" : [["list"]],
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: BASE_URL,
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "next dev",
      url: BASE_URL,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      command: "npm run start:sync",
      url: `http://localhost:${SYNC_PORT}/healthz`,
      // SYNC_DEBUG exposes GET /debug/rooms so e2e can assert the live onSessionRemoved -> evict
      // seam (AC-5.2) after the last socket closes. Test-only; off in dev/prod.
      env: { SYNC_DEBUG: "1" },
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  ],
});
