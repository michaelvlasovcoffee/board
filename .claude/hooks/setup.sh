#!/usr/bin/env bash
# SessionStart hook: prepare the project for an autonomous session.
#  - Installs dependencies if package.json exists but node_modules is missing.
#  - Injects a short project-status note into Claude's context.
# Always exits 0 — it must never block a session from starting.
set -uo pipefail

PROJECT_DIR="${CLAUDE_PROJECT_DIR:-$(pwd)}"
cd "$PROJECT_DIR" 2>/dev/null || exit 0

if [ -f package.json ] && [ ! -d node_modules ]; then
  echo "📦 [setup] node_modules missing — running npm install..." >&2
  if npm install >/dev/null 2>&1; then
    echo "✅ [setup] dependencies installed." >&2
  else
    echo "⚠️  [setup] npm install failed — run it manually." >&2
  fi
fi

branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo 'n/a')"
bootstrapped="no"; [ -f package.json ] && bootstrapped="yes"

# Inject context for Claude (SessionStart additionalContext).
cat <<JSON
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Project 'board' = collaborative whiteboard MVP (Next.js + TypeScript + Postgres). Git branch: ${branch}. Bootstrapped: ${bootstrapped}. Source of truth: docs/PRD.md, docs/ARCHITECTURE.md, docs/ROADMAP.md, and CLAUDE.md. ALWAYS run 'npm run verify' before committing — commits are gated on it. Work on a feature branch; never commit or push to main."}}
JSON
exit 0
