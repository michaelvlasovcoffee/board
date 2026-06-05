export const meta = {
  name: 'build-feature',
  description: 'Build one ROADMAP task end-to-end: plan -> TDD implement -> adversarial review -> fix, gated by `npm run verify`.',
  phases: [
    { title: 'Plan', detail: 'read specs, derive AC + failing tests + files' },
    { title: 'Implement', detail: 'TDD: failing test first, minimal code, verify green' },
    { title: 'Review', detail: 'parallel adversarial reviewers per lens' },
    { title: 'Fix', detail: 'address blocking findings, re-verify' },
  ],
}

// args: a ROADMAP task id/description string, or { task }. Defaults to the next unchecked task.
const task =
  (typeof args === 'string' && args.trim()) ? args.trim()
  : (args && args.task) ? String(args.task)
  : 'the next unchecked task in docs/ROADMAP.md'

log(`build-feature: ${task}`)

const FINDINGS_SCHEMA = {
  type: 'object',
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'title', 'detail'],
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          title: { type: 'string' },
          detail: { type: 'string' },
          file: { type: 'string' },
        },
      },
    },
  },
}
const IMPL_SCHEMA = {
  type: 'object',
  required: ['summary', 'changedFiles', 'verifyPassed'],
  properties: {
    summary: { type: 'string' },
    changedFiles: { type: 'array', items: { type: 'string' } },
    verifyPassed: { type: 'boolean' },
    notes: { type: 'string' },
  },
}

// 1) Plan
phase('Plan')
const plan = await agent(
  `You are planning ONE task for the Board real-time whiteboard MVP.
Task: ${task}
Read docs/PRD.md, docs/ARCHITECTURE.md, docs/ROADMAP.md, docs/CONVENTIONS.md.
Output a tight plan: the exact acceptance criteria (AC-*) this task satisfies, the failing tests to
write first (Vitest for logic/components/API; Playwright two-context for realtime/presence/persistence),
the files to change, and the key risks. Do NOT write any code yet.`,
  {
    label: 'plan',
    phase: 'Plan',
    schema: {
      type: 'object',
      required: ['summary', 'acceptanceCriteria', 'tests', 'files'],
      properties: {
        summary: { type: 'string' },
        acceptanceCriteria: { type: 'array', items: { type: 'string' } },
        tests: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', items: { type: 'string' } },
        risks: { type: 'array', items: { type: 'string' } },
      },
    },
  },
)
log(`plan: ${plan.tests.length} test(s), ${plan.files.length} file(s)`)

// 2) Implement (strict TDD)
phase('Implement')
const impl = await agent(
  `Implement this Board task with strict TDD. Task: ${task}
Plan: ${JSON.stringify(plan)}
Steps: (1) create a branch feat/<task-id>-<slug>; (2) write the failing test(s) from the plan and
confirm they fail; (3) implement the MINIMAL code to pass; (4) run \`npm run verify\` (and
\`npm run test:e2e\` if the task touches realtime/UI/async Server Components) until green.
Obey docs/CONVENTIONS.md (no any, Zod for input, tldraw snapshot -> jsonb, sync server is the only
canvas-state writer). Do NOT commit. Report changed files and whether verify passed.`,
  { label: 'implement', phase: 'Implement', schema: IMPL_SCHEMA },
)
if (!impl.verifyPassed) log('verify NOT green after implement — reviewers will scrutinize')

// 3) Review (adversarial, one agent per lens, in parallel)
phase('Review')
const lenses = [
  { key: 'correctness', focus: 'logic bugs, broken edge cases, realtime race conditions, persistence correctness (debounced jsonb save/load, last-user-leave)' },
  { key: 'ac-coverage', focus: 'does every acceptance criterion have a REAL passing test? missing/weak tests, sleep-based assertions instead of web-first ones, async RSC tested via E2E not Vitest' },
  { key: 'conventions-security', focus: 'docs/CONVENTIONS.md violations, any-types, unvalidated input, secrets, destructive DB usage, the web app writing canvas state (forbidden)' },
]
const reviews = await parallel(
  lenses.map((l) => () =>
    agent(
      `Adversarially review the current git diff (working tree vs main) for Board task: ${task}.
Lens "${l.key}": ${l.focus}.
Be skeptical and specific; cite file:line; report ONLY real issues with a severity.`,
      { label: `review:${l.key}`, phase: 'Review', schema: FINDINGS_SCHEMA },
    ),
  ),
)
const findings = reviews.filter(Boolean).flatMap((r) => r.findings)
const blockers = findings.filter((f) => f.severity === 'blocker' || f.severity === 'major')
log(`review: ${findings.length} finding(s), ${blockers.length} blocking`)

// 4) Fix (only if there are blocking findings)
phase('Fix')
let fix = null
if (blockers.length) {
  fix = await agent(
    `Address these BLOCKING review findings for Board task ${task}, then re-run \`npm run verify\`
(and \`npm run test:e2e\` if relevant) until green. Findings: ${JSON.stringify(blockers)}
Obey docs/CONVENTIONS.md. Report what changed and confirm verify is green.`,
    { label: 'fix', phase: 'Fix', schema: IMPL_SCHEMA },
  )
}

return {
  task,
  plan,
  implement: impl,
  review: { total: findings.length, blocking: blockers.length, findings },
  fix,
  verifyGreen: fix ? fix.verifyPassed : impl.verifyPassed,
  note: blockers.length && !fix ? 'blocking findings were not auto-fixed' : undefined,
}
