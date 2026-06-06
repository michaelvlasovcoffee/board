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
      env: {
        SYNC_DEBUG: "1",
        // T5.1 (NFR-4) handshake security for the live suite:
        // - ALLOWED_ORIGINS must include the web-app origin so the real `useSync` connections from
        //   :3000 (multiplayer/presence/persistence/reconnect) keep reaching OPEN.
        ALLOWED_ORIGINS: BASE_URL,
        // - A SHORT-window per-IP limit: all e2e traffic shares 127.0.0.1, so a long window would let
        //   the busy suites accumulate and false-trip the limiter. A 1s window refills between tests;
        //   30/s is far above any single spec's socket burst, yet low enough that sync-security.spec
        //   can deterministically drive PAST it in one back-to-back burst.
        SYNC_RATE_LIMIT: "30",
        SYNC_RATE_LIMIT_WINDOW_MS: "1000",
      },
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  ],
});
