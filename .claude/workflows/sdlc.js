export const meta = {
  name: 'sdlc',
  description: 'Drive a full ROADMAP phase: discover its tasks, build each via the build-feature pipeline, then assess the phase exit gate.',
  phases: [
    { title: 'Discover', detail: 'extract the phase tasks + exit gate from ROADMAP' },
    { title: 'Build', detail: 'run build-feature per task, in order' },
    { title: 'Gate', detail: 'verify the phase exit gate' },
  ],
}

// args: a ROADMAP phase name ("Phase 0"), or { phase }. Defaults to Phase 0.
const target =
  (typeof args === 'string' && args.trim()) ? args.trim()
  : (args && args.phase) ? String(args.phase)
  : 'Phase 0'

log(`sdlc: ${target}`)

// 1) Discover the phase's tasks + exit gate (read-only)
phase('Discover')
const discovered = await agent(
  `Read docs/ROADMAP.md. For "${target}", extract its tasks IN ORDER with: id, title, whether each is
marked [P] (parallel-safe), dependencies, and the phase's exit-gate text. Do NOT implement anything.`,
  {
    label: 'discover',
    phase: 'Discover',
    schema: {
      type: 'object',
      required: ['phase', 'tasks', 'exitGate'],
      properties: {
        phase: { type: 'string' },
        exitGate: { type: 'string' },
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'title', 'parallelSafe'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              parallelSafe: { type: 'boolean' },
              dependsOn: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
  },
)
log(`${discovered.phase}: ${discovered.tasks.length} task(s)`)

// 2) Build each task in order, reusing the saved build-feature workflow.
//    Sequential keeps a single coherent working tree (safe for a shared repo).
phase('Build')
const results = []
for (const t of discovered.tasks) {
  log(`building ${t.id} — ${t.title}`)
  let r = null
  try {
    r = await workflow('build-feature', `${t.id} — ${t.title}`)
  } catch (e) {
    log(`build-feature failed for ${t.id}: ${String(e).slice(0, 160)}`)
  }
  results.push({ id: t.id, title: t.title, verifyGreen: Boolean(r && r.verifyGreen), note: r && r.note })
  log(`${t.id}: ${r && r.verifyGreen ? 'verify green' : 'NEEDS ATTENTION'}`)
}

// 3) Assess the phase exit gate (read-only; does not fix).
phase('Gate')
const gate = await agent(
  `Assess the exit gate for ${discovered.phase}: "${discovered.exitGate}".
Run \`npm run verify\` and the relevant \`npm run test:e2e\`. Check that each task's acceptance criteria
are actually met by passing tests. Report pass/fail with a concrete reason and any remaining work.
Do NOT change code — only assess.`,
  {
    label: 'gate',
    phase: 'Gate',
    schema: {
      type: 'object',
      required: ['passed', 'reason'],
      properties: {
        passed: { type: 'boolean' },
        reason: { type: 'string' },
        remaining: { type: 'array', items: { type: 'string' } },
      },
    },
  },
)

return { phase: discovered.phase, tasks: results, gate }
