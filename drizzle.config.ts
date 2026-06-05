import { defineConfig } from "drizzle-kit";

// Load local env (.env.local) for CLI commands like `npm run db:generate` / `db:migrate`.
// process.loadEnvFile is available on Node >= 20.6; guard so this never throws in CI.
try {
  process.loadEnvFile(".env.local");
} catch {
  // .env.local may be absent (e.g. CI uses real env vars) — that's fine.
}

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://board:board@localhost:5432/board";

export default defineConfig({
  dialect: "postgresql",
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: DATABASE_URL },
  strict: true,
  verbose: true,
});
