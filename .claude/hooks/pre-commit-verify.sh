#!/usr/bin/env bash
# PreToolUse hook (filtered by `if: Bash(git commit *)`): quality gate.
# Runs `npm run verify` (typecheck + lint + tests) and BLOCKS the commit
# (exit 2) if it fails. Bootstrap-safe: if there is no package.json or no
# `verify` script yet, it allows the commit (exit 0).
set -uo pipefail

PROJECT_DIR="${CLAUDE_PROJECT_DIR:-$(pwd)}"
cd "$PROJECT_DIR" 2>/dev/null || exit 0

# Drain the hook's stdin JSON (the `if` filter already matched the command).
cat >/dev/null 2>&1 || true

# Bootstrap-safe: nothing to verify yet.
[ -f package.json ] || exit 0
node -e 'process.exit((require("./package.json").scripts||{}).verify?0:1)' 2>/dev/null || exit 0

log="$(mktemp -t board-verify.XXXXXX)"
if npm run verify >"$log" 2>&1; then
  rm -f "$log"
  exit 0
fi

{
  echo "❌ Commit blocked by the quality gate: 'npm run verify' failed."
  echo "   Fix the errors below, then run the commit again."
  echo "----------------------------------------------------------------"
  tail -n 60 "$log"
} >&2
rm -f "$log"
exit 2
