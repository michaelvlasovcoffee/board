# Autonomy setup (operator guide)

How to run Board's development fully autonomously, and why some settings must live in **your**
user-level config rather than in the repo.

## Why this is split

Claude Code's auto-mode classifier **blocks a repository from granting itself** broad permissions or
auto mode — a deliberate anti-self-modification guard. So:

- The repo's `.claude/settings.json` ships only **deny-rules** (hard safety) + **hooks** (the quality
  gate). These restrict and automate; they grant nothing.
- **Auto mode** and any **broad allow-list** must be enabled by *you* in `~/.claude/settings.json`.
  You authorizing it is exactly the human-in-the-loop the guard is asking for.

## 1. Enable auto mode (user-level)

Requires Claude Code v2.1.83+ and Opus 4.6+/Sonnet 4.6+. Either press `Shift+Tab` → **Auto** each
session, or make it the default in `~/.claude/settings.json`:

```jsonc
{
  "permissions": { "defaultMode": "auto" },

  // Optional: tell the classifier what infrastructure is trusted, to cut false-positive blocks.
  "autoMode": {
    "environment": [
      "$defaults",
      "Local development of the Board whiteboard MVP (Next.js + TypeScript + Postgres).",
      "Trusted: localhost, this git repository and its remotes, local Postgres at localhost:5432.",
      "Package manager: npm. Dev servers: next dev (:3000) and the tldraw sync server (:5858)."
    ]
  }
}
```

> `defaultMode: "auto"` is **ignored** in project/local settings (v2.1.142+) — it only works in
> `~/.claude/settings.json`.

## 2. Enable ultracode

Per session: `/effort ultracode` (or put the word `ultracode` in a prompt). This makes Claude plan a
multi-agent workflow for each substantive task. The repo already sets
`workflowKeywordTriggerEnabled: true` so the keyword trigger works.

## 3. (Optional) Opt-in allow-list — fewer prompts outside auto mode

The repo intentionally ships **no** `allow` rules. If you want fewer prompts when running in
`acceptEdits`/`default` mode, add this `allow` block yourself — to `~/.claude/settings.json` (applies
everywhere) or paste it into the project's `.claude/settings.json` `permissions` (you authorizing it
is fine; the repo just can't self-grant it).

```jsonc
{
  "permissions": {
    "allow": [
      "Bash(npm test)", "Bash(npm run test:*)", "Bash(npm run lint)", "Bash(npm run lint:*)",
      "Bash(npm run typecheck)", "Bash(npm run format)", "Bash(npm run verify)",
      "Bash(npm run build)", "Bash(npm run dev)", "Bash(npm install)", "Bash(npm ci)",
      "Bash(npm run db:generate)", "Bash(npm run db:migrate)", "Bash(npm run db:push)",
      "Bash(npm run db:studio)", "Bash(npx tsc --noEmit)", "Bash(npx vitest*)",
      "Bash(npx playwright test*)",
      "Bash(git status)", "Bash(git status *)", "Bash(git diff)", "Bash(git diff *)",
      "Bash(git log *)", "Bash(git show *)", "Bash(git add *)", "Bash(git restore *)",
      "Bash(git switch *)", "Bash(git checkout *)", "Bash(git branch)", "Bash(git branch *)",
      "Bash(git commit *)", "Bash(git merge *)", "Bash(git stash*)",
      "Bash(git push origin HEAD*)", "Bash(git push -u origin *)",
      "Bash(docker compose up -d db)", "Bash(docker compose up -d)",
      "Edit(app/**)", "Edit(components/**)", "Edit(lib/**)", "Edit(server/**)",
      "Edit(drizzle/**)", "Edit(scripts/**)", "Edit(tests/**)", "Edit(e2e/**)",
      "Edit(docs/**)", "Edit(*.ts)", "Edit(*.tsx)", "Edit(*.json)", "Edit(*.css)", "Edit(*.md)"
    ]
  }
}
```

> Note: **in auto mode, broad allow rules (`Bash(npm run *)`, package-manager runs) are dropped** and
> the classifier governs instead — so this list mainly helps in `acceptEdits`/`default` mode. The
> repo's **deny** rules remain the durable guardrail in every mode.

## 4. What the repo already enforces (no action needed)

- **Deny-rules** (`.claude/settings.json`): block `rm -rf`, force-push, push to `main`/`master`/
  `production`, `git reset --hard`, destructive DB (`db:reset`/`db:drop`/`prisma migrate reset`/`dropdb`),
  `curl|bash`, reading `.env*`, editing `.git`/`.env`.
- **Hooks**: `SessionStart` installs deps + injects project context; `PreToolUse` runs `npm run verify`
  before every commit (blocks red commits) and guards pushes to protected branches.
