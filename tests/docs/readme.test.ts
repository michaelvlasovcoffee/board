import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// T6.1 — docs-accuracy guard. The README is the operator's only run/usage + deploy reference
// (PRD §6 DoD clause 4: a human following ONLY the README starts Postgres, runs `npm run dev`,
// opens two windows on a board link, and collaborates live). Docs ship no behavior, so these
// pure assertions are the standing proof that the README stays true to package.json and
// .env.example — they run in the always-on `npm run verify` lane and fail the moment a script,
// env var, or status claim drifts. (The e2e suite remains the behavioral proof.)

// `npm run verify` runs Vitest from the repo root, so cwd is the project root.
const ROOT = process.cwd();
const readme = readFileSync(join(ROOT, "README.md"), "utf8");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};
const envExample = readFileSync(join(ROOT, ".env.example"), "utf8");

// Env vars the README is allowed to name that intentionally live OUTSIDE .env.example: SYNC_DEBUG
// is a test-only seam (off in prod) and NODE_ENV is a platform builtin.
const ENV_EXCEPTIONS = new Set(["SYNC_DEBUG", "NODE_ENV"]);

// `npm run <name>` occurrences the README mentions.
function npmScriptsCited(text: string): string[] {
  const found = new Set<string>();
  const re = /npm run ([a-z][a-z0-9:-]*)/gi;
  let m: RegExpExecArray | null;
  m = re.exec(text);
  while (m !== null) {
    found.add(m[1] as string);
    m = re.exec(text);
  }
  return [...found];
}

// Uppercase ENV_VAR tokens the README names (UPPER_SNAKE, length >= 4 to skip acronyms like HTTP).
function envVarsNamed(text: string): string[] {
  const found = new Set<string>();
  const re = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g;
  let m: RegExpExecArray | null;
  m = re.exec(text);
  while (m !== null) {
    found.add(m[1] as string);
    m = re.exec(text);
  }
  return [...found];
}

// A script that shells a local file via `tsx <file>` / `node <file>` is broken if that file is
// missing — running it fails ERR_MODULE_NOT_FOUND. Pull the target path so we can prove it resolves.
// (e.g. `tsx scripts/seed.ts` -> `scripts/seed.ts`; `node scripts/verify-db.mjs` -> that file.)
function scriptFileTarget(command: string): string | null {
  const m = /\b(?:tsx(?:\s+watch)?|node)\s+(\.?[\w./-]+\.(?:ts|mts|cts|js|mjs|cjs))\b/.exec(
    command,
  );
  return m ? (m[1] as string) : null;
}

describe("README — accuracy guard (T6.1)", () => {
  it("cites only real package.json scripts", () => {
    const cited = npmScriptsCited(readme);
    const real = new Set(Object.keys(pkg.scripts));
    const unknown = cited.filter((name) => !real.has(name));
    expect(unknown, `README cites scripts not in package.json: ${unknown.join(", ")}`).toEqual([]);
    // Sanity: the run/usage core must actually be referenced.
    expect(cited).toContain("dev");
    expect(cited).toContain("verify");
  });

  it("cites no script whose underlying file target is missing (a broken command)", () => {
    const cited = npmScriptsCited(readme).filter((name) => name in pkg.scripts);
    const broken = cited
      .map((name) => ({ name, file: scriptFileTarget(pkg.scripts[name] as string) }))
      .filter((s) => s.file !== null && !existsSync(join(ROOT, s.file as string)))
      .map((s) => `${s.name} -> ${s.file}`);
    expect(
      broken,
      `README documents scripts whose target file is missing (running them fails): ${broken.join(", ")}`,
    ).toEqual([]);
  });

  it("has no stale Phase-0 / pre-bootstrap 'no app code yet' framing", () => {
    const stale = [
      "кода приложения ещё нет",
      "no app code",
      "only specifications",
      "Pre-bootstrap",
      "pre-bootstrap",
      "after Phase 0 bootstrap exists",
    ];
    for (const phrase of stale) {
      expect(readme.includes(phrase), `README still contains stale claim: "${phrase}"`).toBe(false);
    }
  });

  it("documents the four load-bearing env vars for run + split deploy", () => {
    for (const v of [
      "DATABASE_URL",
      "NEXT_PUBLIC_SYNC_URL",
      "ALLOWED_ORIGINS",
      "SYNC_TRUST_PROXY",
    ]) {
      expect(readme.includes(v), `README must document env var ${v}`).toBe(true);
    }
  });

  it("only names env vars that exist in .env.example (or a known exception)", () => {
    const named = envVarsNamed(readme);
    const missing = named.filter((v) => !ENV_EXCEPTIONS.has(v) && !envExample.includes(v));
    expect(
      missing,
      `README names env vars absent from .env.example: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("carries the Phase-5 prod deploy gotchas (403 origin refusal, wss, healthz)", () => {
    // ADR-0017: a present-but-disallowed Origin is refused 403 unless ALLOWED_ORIGINS includes the web origin.
    expect(readme).toMatch(/403/);
    // The browser must reach the sync server over TLS in production.
    expect(readme.toLowerCase()).toContain("wss");
    // NFR-6 liveness endpoint.
    expect(readme).toContain("/healthz");
  });

  it("documents the split deploy of web vs sync vs db", () => {
    const lower = readme.toLowerCase();
    expect(lower).toContain("deploy");
    expect(lower).toContain("sync server");
    // The three deploy targets are split across distinct hosts.
    expect(lower).toContain("vercel");
  });

  it("documents how to start the web app in production (PRD §6 DoD clause 4)", () => {
    // The prod web entrypoint is `next start` (run via the `start` script T6.1 added). The README must
    // tell a human how to launch it, regardless of whether the package.json `start` script exists — so
    // this asserts unconditionally (an earlier conditional form silently no-op'd once `start` was added).
    expect(
      readme.includes("next start"),
      "README must document how to start the web app in prod (e.g. `npm run start` / `next start`)",
    ).toBe(true);
  });
});
