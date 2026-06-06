# CLAUDE.md — Board (operating manual)

**Board** is a collaborative real-time whiteboard (Miro-like) MVP: **Next.js (App Router) +
TypeScript + PostgreSQL**, canvas via **tldraw**, multiplayer via **tldraw sync**. Built
autonomously, spec-first. This file is loaded every session — keep it lean; depth lives in `docs/`.

## Golden rules
1. **Spec-driven.** `docs/PRD.md` is the source of truth; build strictly from `docs/ROADMAP.md`,
   one task at a time. Don't invent scope — deferred items are listed in PRD §7.
2. **Verification-first.** Write the failing test first; close the loop with `npm run verify`.
   *If you can't verify it, don't ship it.*
3. **Never break `main`.** One feature branch per task; never commit/push to `main` (it's blocked).
4. **Two processes.** Web app **and** a persistent sync server. The sync server is the **only**
   writer of canvas state; the web app only reads metadata and renders. (Why: ARCHITECTURE §1.)
5. **Respect guardrails.** If a command is denied, **stop and surface it** — never work around it.

## Commands
```
npm run dev        # web (:3000) + sync (:5858) together
npm run verify     # typecheck + lint + unit tests  ← the commit gate; must be green
npm run test:e2e   # Playwright (multiplayer/realtime/RSC); run for those tasks
npm run db:generate / db:migrate / db:studio   # Drizzle (NEVER db:reset/db:drop — destructive)
docker compose up -d db    # local Postgres
```

## Per-task loop (every ROADMAP item)
1. `git switch -c feat/<task-id>-<slug>` · read the task, its `AC-*`, and the relevant ARCHITECTURE §.
2. **Failing test first** (Vitest for logic/components/API; Playwright two-context for realtime/presence).
3. Implement the smallest change to pass it.
4. `npm run verify` (+ `npm run test:e2e` for UI/realtime) until green.
5. Commit (Conventional Commits; the pre-commit hook re-runs `verify`). Tick the ROADMAP box.
6. Capture any non-trivial decision as a new `docs/decisions/ADR-XXXX.md`.

## Definition of Done
A task is done only when its `AC-*` are covered by passing tests, `verify` (and relevant `test:e2e`)
are green, no new `any` / disabled lint rules, ROADMAP updated, branch merged, tree clean.
Full criteria: `docs/CONVENTIONS.md` §9 and `docs/PRD.md` §6.

## Conventions (summary — full detail in `docs/CONVENTIONS.md`)
- TypeScript `strict`; no `any`; validate external input with Zod.
- Biome for lint+format (`npm run lint:fix`). Drizzle schema lives only in `lib/db/schema.ts`.
- tldraw snapshot → Postgres `jsonb`. Persist debounced; presence is ephemeral.
- **tldraw sync APIs evolve — verify against https://tldraw.dev/docs/sync before implementing Phase 3.**

## Map
| Need | File |
| --- | --- |
| What to build / acceptance criteria | `docs/PRD.md` |
| How it's designed (topology, data model, flows) | `docs/ARCHITECTURE.md` |
| Build order (phased tasks + gates) | `docs/ROADMAP.md` |
| Standards, testing, git, DoD | `docs/CONVENTIONS.md` |
| Why key choices were made | `docs/decisions/` |
| Multi-agent SDLC workflows | `.claude/workflows/` (`/sdlc`, `/build-feature`, `/review`) |

## Status
**MVP COMPLETE — Phases 0–6 done & merged to `main`.** PRD §6 Definition of Done is met: `verify` green
(275 pass / 27 DB-skip; 302 with `DATABASE_URL`), `test:e2e` green (43 pass, 0 flaky — two-context
multiplayer, reconnect, presence, persistence/restart, security, perf), perf p50 ≈ 32 ms / ≥10 concurrent.
Boards CRUD + local identity; tldraw canvas backed by the `useSync` store (sync server is the only
Postgres writer); multiplayer convergence, reconnect-without-loss, live cursors + presence, hardened
sync handshake, structured logs, a11y + capability-URL share link. See **`docs/RUN-REPORT.md`** for the
full report and the local run/evaluate steps. Post-MVP work starts from a new PRD entry (deferred items: PRD §7).
