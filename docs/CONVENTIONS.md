# Board — Conventions & Engineering Standards

> How code is written, tested, and accepted. This is binding for the autonomous loop.
> `CLAUDE.md` links here; keep the two consistent.

---

## 1. The verification contract (most important)

A single command produces the pass/fail signal the agent's loop closes on:

```
npm run verify   # = typecheck (tsc --noEmit) → lint (biome check) → unit tests (vitest run)
```

- **`verify` is fast and runs on every commit** (enforced by `.claude/hooks/pre-commit-verify.sh`).
  Never commit with `verify` red.
- **E2E is separate and heavier:** `npm run test:e2e` (Playwright). Run it for any task touching
  realtime, presence, persistence, or UI flows. It is the gate for Phases 2–6, run in CI, and
  required before declaring an `AC-*` met — but it is **not** in `verify` (it needs running servers).

> Rationale (Anthropic): *"Give Claude something that produces a pass or fail, and the loop closes
> on its own."* If you can't verify a change, don't ship it.

## 2. TypeScript

- `strict: true`, plus `noUncheckedIndexedAccess`, `noImplicitOverride`.
- **No `any`.** Use `unknown` + narrowing, or a real type. If `any` is truly unavoidable, isolate it
  behind a typed boundary and leave a one-line `// why:` comment.
- Validate all external input (API bodies, env) with **Zod**; never trust client/network data.
- Prefer `type` aliases for data; `interface` for extensible contracts. Export types from `lib/types`.

## 3. Linting & formatting — Biome

Single tool for lint + format (`biome check`). No ESLint/Prettier (ADR-0002).
- Run `npm run lint:fix` / `npm run format` before committing; `verify` runs `biome check` (no writes).
- Keep `biome.json` strict but pragmatic; do not disable rules to make code pass — fix the code.

## 4. Project structure

```
app/                Next.js App Router (routes, API handlers, layouts)
components/          React components ('use client' where interactive)
lib/                shared, framework-agnostic code
  db/               Drizzle schema + client (imported by app AND server)
  identity.ts       local user identity (name/color)
  types/            shared types, Zod schemas
server/             the persistent sync server (NOT bundled into Next.js)
  sync-server.ts    ws + TLSocketRoom
  persistence.ts    snapshot load/save via Drizzle
drizzle/            generated migrations
scripts/            seed.ts and one-off scripts
tests/              Vitest unit/integration (*.test.ts)
e2e/                Playwright specs (*.spec.ts)
docs/               PRD, ARCHITECTURE, ROADMAP, CONVENTIONS, decisions/
```

- `lib/db` is the **only** place that defines the schema; both the web app and the sync server import it.
- Keep Server Components server-only; mark interactive components `'use client'`. The canvas is a Client Component.

## 5. Testing strategy

| Layer | Tool | What |
| --- | --- | --- |
| Pure logic | **Vitest** | id gen, debounce, snapshot↔schema mapping, Zod validators |
| Sync components / hooks | **Vitest** + Testing Library (happy-dom) | rendering, props, events |
| API routes | **Vitest** (integration) | boards CRUD against a **test database** |
| Async Server Components | **Playwright** | Vitest can't test async RSC ([Next.js docs](https://nextjs.org/docs/app/guides/testing/vitest)) |
| Realtime / presence / persistence | **Playwright multi-context** | the multiplayer truth |

### Multiplayer = two browser contexts
The canonical pattern ([Playwright](https://playwright.dev/docs/browser-contexts)) — two contexts in one
run are two independent users:

```ts
// e2e/multiplayer.spec.ts (shape)
test('a shape drawn by Alice appears for Bob', async ({ browser }) => {
  const boardId = await createBoard()
  const alice = await (await browser.newContext()).newPage()
  const bob   = await (await browser.newContext()).newPage()
  await alice.goto(`/board/${boardId}`)
  await bob.goto(`/board/${boardId}`)

  await drawRectangle(alice)                                  // act as Alice
  await expect(bobSeesShapeCount(bob)).resolves.toBe(1)       // assert on Bob, < 200ms budget
})
```

- Every `AC-*` must have a test. Write the **failing test first** (TDD), then implement.
- E2E `webServer` config boots Postgres-backed web + sync; seed a fresh board per test; clean up.
- Don't assert on wall-clock sleeps; poll/await with Playwright web-first assertions and timeouts.

## 6. Database & migrations

- Schema lives in `lib/db/schema.ts`. **Never hand-edit generated SQL** in `drizzle/`.
- Change flow: edit schema → `npm run db:generate` → review the migration → `npm run db:migrate`.
- `db:reset`/`db:drop` and `drizzle-kit push --force` are **forbidden** (deny-listed); they destroy data.
- tldraw snapshots are JSON → `jsonb` column (not `bytea`). Keep snapshot writes idempotent.

## 7. Realtime conventions

- The **sync server is the only writer of canvas state**; the web app only reads metadata and renders.
- Persist **debounced** (~1–2 s) and on room eviction; never on every keystroke.
- Treat presence as ephemeral (never persisted). Throttle cursor broadcasts.
- Before implementing sync, **read the current tldraw sync docs** and match the live API.

## 8. Git & commits

- One feature branch per ROADMAP task: `feat/<task-id>-<slug>` (or `fix/`, `chore/`, `docs/`).
- **Never commit or push to `main`** (push-guard + deny rules enforce this); integrate via merge/PR.
- **Conventional Commits**: `feat: …`, `fix: …`, `test: …`, `docs: …`, `refactor: …`, `chore: …`.
- Small, reviewable commits. The pre-commit hook runs `verify`; a red commit is blocked by design.

## 9. Definition of Done (per task)

A task is done only when **all** hold:
1. Its `AC-*` are covered by passing tests (unit and/or Playwright as the table dictates).
2. `npm run verify` is green; relevant `npm run test:e2e` is green.
3. No new `any`, no disabled lint rules, no `TODO` left in shipped paths without an issue/ADR.
4. `docs/ROADMAP.md` is updated; any non-trivial decision is captured as an ADR.
5. Branch merged to `main`; working tree clean.

## 10. When stuck / ambiguous
- If a requirement is ambiguous, prefer the **simplest interpretation that satisfies the AC**, and
  record the assumption in the PR description and (if architectural) an ADR.
- If blocked by a missing capability (e.g., a denied command), **stop and surface it** — do not work
  around guardrails. The guardrails are intentional.
