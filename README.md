# Board — collaborative real-time whiteboard (MVP)

A Miro-like whiteboard: infinite canvas, shapes, sticky notes, multiplayer live cursors, CRDT-style
sync. **Next.js (App Router) + TypeScript + PostgreSQL**, canvas via **tldraw**, multiplayer via
**tldraw sync**. This repository is set up to be **built autonomously by Claude Code** (auto mode +
ultracode), spec-first.

> **Сейчас здесь только спецификации и автономный harness — кода приложения ещё нет.**
> Первый шаг разработки (ROADMAP Phase 0) — бутстрап Next.js до «зелёного» `npm run verify`.

---

## 🤖 Запуск автономной разработки (auto mode + ultracode)

1. **Включите auto mode** (на уровне пользователя — проект не может включить его сам):
   - `Shift+Tab` → выберите **Auto**, или
   - добавьте в `~/.claude/settings.json`: `{ "permissions": { "defaultMode": "auto" } }`
     (нужен Opus 4.6+/Sonnet 4.6+). Опционально — см. «Operator setup» ниже.
2. **Включите ultracode**: команда `/effort ultracode` (или слово `ultracode` в запросе) — тогда
   Claude планирует workflow на каждую задачу.
3. **Запустите SDLC** одним из способов:
   - скажите: «Start ROADMAP Phase 0», либо
   - запустите workflow: `/sdlc Phase 0` → затем `/sdlc Phase 1` … (фаза за фазой), либо
   - одна задача: `/build-feature T0.1`.
4. **Следите за прогрессом**: `/workflows` (живое дерево агентов). Ревью диффа: `/review`.

Источник истины — `docs/PRD.md`; план — `docs/ROADMAP.md`; правила агента — `CLAUDE.md`.
Каждый коммит проходит гейт `npm run verify` (typecheck + lint + tests).

---

## 🚀 Local run (after Phase 0 bootstrap exists)

Prerequisites: **Node 20+**, **Docker** (for Postgres), npm.

```bash
cp .env.example .env.local        # adjust if needed
docker compose up -d db           # local Postgres on :5432
npm install
npm run db:migrate                # apply Drizzle migrations
npm run dev                       # web :3000  +  sync server :5858 (concurrently)
```

Open the same board link in **two browser windows** to see live multiplayer.

```
Browser ─(HTTP)→ Next.js web app (:3000) ─(Drizzle)→ Postgres   ← board metadata
   │
   └──(WebSocket)→ Sync server (:5858) ─(Drizzle)→ Postgres      ← canvas snapshots
```

The **sync server must be a persistent process** — it cannot run on Vercel serverless functions
(see `docs/ARCHITECTURE.md` §1). Deploy split: web → Vercel; sync → Railway/Render/Fly; db → Neon/Supabase.

---

## 🗺️ Repository map

| Path | What |
| --- | --- |
| `docs/PRD.md` | Requirements + EARS acceptance criteria (source of truth) |
| `docs/ARCHITECTURE.md` | Design: two-process topology, data model, flows |
| `docs/ROADMAP.md` | Phased, agent-sized build plan with verification gates |
| `docs/CONVENTIONS.md` | Standards, testing strategy, Definition of Done |
| `docs/decisions/` | ADRs (why tldraw sync; why Drizzle/Biome) |
| `CLAUDE.md` / `AGENTS.md` | Agent operating manual |
| `.claude/workflows/` | SDLC workflows: `/sdlc`, `/build-feature`, `/review` |
| `.claude/agents/` | Subagents: implementer, test-author, reviewer, spec-writer |
| `.claude/settings.json` | Permission deny-rules + quality-gate hooks |

---

## 🔧 Operator setup (optional, recommended)

Auto mode and the broad allow-list belong in **your** `~/.claude/settings.json` (a repo cannot grant
itself auto mode or broad permissions — the classifier blocks that by design). See
`docs/AUTONOMY.md` for a ready-to-paste user-level snippet (auto mode default, trusted-infra hints,
and an opt-in allow-list that reduces prompts outside auto mode).
