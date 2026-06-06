// `npm run verify:db` — the LIVE-Postgres lane of the verification contract (CONVENTIONS §1).
//
// `npm run verify` is the fast, connection-less lane: the DATABASE_URL-gated integration tests
// (tests/server/persistence.int.test.ts, tests/server/rooms.int.test.ts — the load-bearing proof of
// T2.3/T2.4: jsonb round-trip, debounced save-on-change into Postgres, final-persist on eviction, and
// real-room cold-load) `describe.skipIf(!hasDb)` themselves out when DATABASE_URL is unset. This script
// is the lane that ACTUALLY RUNS them: it guarantees DATABASE_URL is set, applies migrations, and then
// runs the SAME suite (typecheck + lint + test) with that env exported to the children — so the
// DB-gated tests execute instead of silently skipping while reporting green.
//
// DATABASE_URL resolution (first match wins), so this is self-contained on a dev machine yet honours CI:
//   1. an already-exported DATABASE_URL (CI sets it at the job level — .github/workflows/ci.yml);
//   2. .env.local (the dev's local config — same file the sync server loads via process.loadEnvFile);
//   3. the docker-compose.yml default (postgres://board:board@localhost:5432/board).
// If after all that DATABASE_URL is still unusable we EXIT NON-ZERO with guidance — never run the suite
// with the gate silently off (that was the bug this script fixes: a green run that proved nothing).

import { spawnSync } from "node:child_process";

const DOCKER_COMPOSE_DEFAULT = "postgres://board:board@localhost:5432/board";

// 2. Pull DATABASE_URL out of .env.local if the shell did not already export it. `loadEnvFile` does NOT
//    overwrite an existing process.env value, so an already-set (CI) DATABASE_URL wins.
if (!process.env.DATABASE_URL) {
  try {
    process.loadEnvFile(".env.local");
  } catch {
    // No .env.local — fall through to the docker-compose default below.
  }
}

// 3. Last resort: the local docker Postgres from docker-compose.yml, so `verify:db` works out of the
//    box after `docker compose up -d db` without any manual env export.
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = DOCKER_COMPOSE_DEFAULT;
  console.log(
    `[verify:db] DATABASE_URL not set — defaulting to the docker-compose Postgres (${DOCKER_COMPOSE_DEFAULT}).`,
  );
}

const url = process.env.DATABASE_URL;
if (!url.startsWith("postgres://") && !url.startsWith("postgresql://")) {
  console.error(
    `[verify:db] DATABASE_URL is set but is not a postgres:// URL (got "${url}"). Refusing to run — ` +
      "the DB-gated integration tests would not exercise Postgres. Fix DATABASE_URL and retry.",
  );
  process.exit(1);
}

console.log(
  `[verify:db] running the live-Postgres lane against ${url.replace(/:[^:@/]*@/, ":***@")}`,
);

// Run each step with DATABASE_URL exported to the child. `db:migrate` first so board_snapshots / boards
// exist; then the SAME steps as `verify` — but now the DB-gated tests are ACTIVE, not skipped.
const steps = [
  ["npm", ["run", "db:migrate"]],
  ["npm", ["run", "typecheck"]],
  ["npm", ["run", "lint"]],
  ["npm", ["run", "test"]],
];

for (const [cmd, args] of steps) {
  const result = spawnSync(cmd, args, {
    stdio: "inherit",
    env: process.env,
    shell: process.platform === "win32",
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
