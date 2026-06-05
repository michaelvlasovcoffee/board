import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Vitest config for unit/component/API tests (Vitest run is part of `npm run verify`).
// Realtime/presence/persistence and async Server Components are tested with Playwright instead
// (see playwright.config.ts and docs/CONVENTIONS.md §5).
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
    },
  },
  test: {
    environment: "happy-dom",
    globals: true,
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/**/*.test.{ts,tsx}"],
    exclude: ["node_modules", "e2e", ".next"],
  },
});
