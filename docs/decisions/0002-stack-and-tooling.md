# ADR-0002 — Stack & tooling

**Status:** Accepted · **Date:** 2026-06-05

## Context

Fixed by the project owner: **Next.js (App Router) + TypeScript + PostgreSQL**, focused MVP, built
autonomously. We need the remaining tooling to **maximize an AI agent's ability to self-verify**
(fast, deterministic pass/fail). The deep research **did not verify** ORM, linter, or TS-strictness
choices (it flagged these as open questions). The decisions below are **engineering judgment**, not
research-backed claims — labeled as such for honesty.

## Decisions

| Area | Choice | Why (for autonomous self-verification) |
| --- | --- | --- |
| Framework | **Next.js App Router + TS** | Owner-specified; strong conventions. |
| ORM / migrations | **Drizzle + drizzle-kit** *(judgment)* | TS-native schema = types flow into `verify`; explicit, reviewable SQL migrations; lightweight. (Prisma is the mature alternative; heavier, separate schema language.) |
| Lint + format | **Biome** *(judgment)* | One fast tool for lint+format → simpler `verify`, fewer configs for the agent to keep consistent. (ESLint+Prettier is the ecosystem-standard alternative; more plugins, slower, two configs.) |
| Unit/component tests | **Vitest** + Testing Library (happy-dom) | Fast; Vite-native; the default for this stack. |
| E2E | **Playwright** | Multi-browser-context = real multiplayer testing ([docs](https://playwright.dev/docs/browser-contexts)); also covers async Server Components, which **Vitest cannot test** ([Next.js](https://nextjs.org/docs/app/guides/testing/vitest)). |
| TS strictness | `strict` + `noUncheckedIndexedAccess` + `noImplicitOverride` | Maximizes the static signal the agent gets from `tsc`. |
| Validation | **Zod** | Runtime validation of API/env input; pairs with TS types. |
| Realtime | tldraw sync (see **ADR-0001**) | — |
| Dev orchestration | **concurrently** + **tsx** | Run web + sync together; run/watch the TS sync server without a build step. |

## Consequences

- `npm run verify` = `tsc --noEmit && biome check . && vitest run` — fast, deterministic, the commit gate.
- Two test runners by design: **Vitest** (logic/components/API) and **Playwright** (realtime/RSC/flows).
- **Reversibility:** Drizzle↔Prisma and Biome↔ESLint are localized swaps (config + scripts); the `verify`
  contract and ROADMAP gates stay identical, so a change here does not ripple into product code.
- **Deferred** (post-MVP, not built now): real accounts/auth (NextAuth/Better-Auth), CI provider config,
  asset/image uploads, rate-limiting middleware beyond the sync server, observability backends.

## Note on research scope

These tooling choices were **not** among the research's verified claims (absence of a verified claim
≠ the choice is wrong). If a future requirement contradicts a choice here, supersede this ADR rather
than silently diverging.
