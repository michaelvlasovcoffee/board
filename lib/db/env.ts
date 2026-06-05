import { z } from "zod";

// Validate the DATABASE_URL before we ever open a connection (CONVENTIONS §2: never trust env).
// Pure function so it is unit-testable without a live DB (part of `npm run verify`).
const databaseUrlSchema = z
  .string()
  .min(1, "DATABASE_URL is required")
  .refine(
    (url) => url.startsWith("postgres://") || url.startsWith("postgresql://"),
    "DATABASE_URL must be a postgres:// or postgresql:// connection string",
  );

const envSchema = z.object({ DATABASE_URL: databaseUrlSchema });

/**
 * Parse and validate the Postgres connection string from an env-like record.
 * Throws (ZodError) on a missing/empty/non-postgres URL. Returns the validated URL string.
 */
export function parseDatabaseUrl(env: Record<string, string | undefined>): string {
  return envSchema.parse(env).DATABASE_URL;
}
