import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// T6.1 — link-existence guard. Every repo-relative path the README points an operator to must
// exist, so the run/usage + deploy walkthrough never dead-ends on a moved or renamed file.

// `npm run verify` runs Vitest from the repo root, so cwd is the project root.
const ROOT = process.cwd();
const readme = readFileSync(join(ROOT, "README.md"), "utf8");

// Backtick-quoted repo-relative paths that look like real files/dirs (contain a slash or a dot,
// e.g. `docs/PRD.md`, `.env.example`, `server/sync-server.ts`). Skips URLs and bare words.
function repoRelativePaths(text: string): string[] {
  const found = new Set<string>();
  const re = /`([A-Za-z0-9._][A-Za-z0-9._/-]*\/[A-Za-z0-9._/-]*|\.[a-z][a-z.]*)`/g;
  let m: RegExpExecArray | null;
  m = re.exec(text);
  while (m !== null) {
    const raw = m[1] as string;
    if (!raw.includes("://") && !raw.startsWith("http")) {
      // Drop a trailing slash so a dir path still resolves via existsSync.
      found.add(raw.replace(/\/$/, ""));
    }
    m = re.exec(text);
  }
  return [...found];
}

// True for paths git ignores (e.g. `.env.local`, which the quick-start tells the operator to
// `cp` into place). Such paths exist on a dev box but NOT in a fresh clone / CI, so asserting they
// resolve on disk would make this gate environment-dependent (green locally, RED in CI) — the exact
// "never break main" failure mode the harness prevents. We assert only against tracked files.
function isGitIgnored(path: string): boolean {
  try {
    // `git check-ignore` exits 0 (prints the path) when ignored, 1 (no output) when tracked.
    execFileSync("git", ["check-ignore", "-q", "--", path], { cwd: ROOT });
    return true;
  } catch {
    return false;
  }
}

describe("README — relative links resolve (T6.1)", () => {
  // Operators are told to create gitignored files (`.env.local`); only check what ships in the repo.
  const paths = repoRelativePaths(readme).filter((p) => !isGitIgnored(p));

  it("references at least the core docs by path", () => {
    expect(paths).toContain("docs/PRD.md");
    expect(paths).toContain("docs/ROADMAP.md");
  });

  it("every repo-relative path it cites exists on disk", () => {
    const missing = paths.filter((p) => !existsSync(join(ROOT, p)));
    expect(missing, `README points to paths that do not exist: ${missing.join(", ")}`).toEqual([]);
  });
});
