# AGENTS.md

This project's agent instructions live in **[`CLAUDE.md`](./CLAUDE.md)** — read it first.

Quick orientation for any coding agent:
- **Source of truth:** `docs/PRD.md` (requirements) · `docs/ARCHITECTURE.md` (design) ·
  `docs/ROADMAP.md` (phased tasks) · `docs/CONVENTIONS.md` (standards).
- **Verify before you ship:** `npm run verify` (typecheck + lint + unit) is the commit gate;
  `npm run test:e2e` (Playwright) for realtime/UI.
- **Guardrails:** never commit/push to `main`; never run destructive DB commands; one feature
  branch per task; if a command is denied, stop and surface it.
- **Start at** ROADMAP Phase 0 (bootstrap to a green baseline).
