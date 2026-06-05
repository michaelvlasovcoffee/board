export const meta = {
  name: 'review',
  description: 'Adversarial multi-lens review of the current git diff, with find -> verify to kill false positives. Read-only: reports, does not fix.',
  phases: [
    { title: 'Review', detail: 'one reviewer per lens, in parallel' },
    { title: 'Verify', detail: 'try to refute each blocking finding' },
  ],
}

// args: optional scope string. Defaults to the working-tree diff vs main.
const scope =
  (typeof args === 'string' && args.trim()) ? args.trim() : 'the current working-tree diff vs main'

log(`review: ${scope}`)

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

// 1) Parallel review, one agent per lens
phase('Review')
const lenses = [
  { key: 'correctness', focus: 'logic bugs, edge cases, realtime race conditions, persistence correctness (jsonb snapshot load/save, debounce, last-user-leave eviction)' },
  { key: 'security', focus: 'capability-URL assumptions, Zod input validation, secrets, destructive DB, message/snapshot size + connection rate limits on the sync server, CSRF on API routes' },
  { key: 'ac-coverage', focus: 'every changed behavior has a REAL test; Playwright two-context for multiplayer; no sleep-based assertions; async Server Components covered by E2E not Vitest' },
  { key: 'simplicity', focus: 'dead code, duplication, needless complexity, any-types, and the web app writing canvas state (forbidden — only the sync server may)' },
]
const reviews = await parallel(
  lenses.map((l) => () =>
    agent(
      `Adversarially review ${scope} for the Board project through the "${l.key}" lens: ${l.focus}.
Ground yourself in docs/PRD.md and docs/CONVENTIONS.md. Be specific (file:line). Report ONLY real issues.`,
      { label: `review:${l.key}`, phase: 'Review', schema: FINDINGS_SCHEMA },
    ),
  ),
)
const findings = reviews.filter(Boolean).flatMap((r) => r.findings)
const blocking = findings.filter((f) => f.severity !== 'minor')
log(`found ${findings.length} (${blocking.length} blocking) — verifying`)

// 2) Adversarially verify blocking findings (kill false positives)
phase('Verify')
const verified = await parallel(
  blocking.map((f) => () =>
    agent(
      `Try to REFUTE this code-review finding about the Board diff. Default to real=false unless you can
confirm it with concrete evidence from the code. Finding: ${JSON.stringify(f)}`,
      {
        label: `verify:${(f.title || '').slice(0, 32)}`,
        phase: 'Verify',
        schema: {
          type: 'object',
          required: ['real', 'reason'],
          properties: { real: { type: 'boolean' }, reason: { type: 'string' } },
        },
      },
    ).then((v) => ({ ...f, verdict: v })),
  ),
)
const confirmed = verified.filter(Boolean).filter((f) => f.verdict && f.verdict.real)

return {
  scope,
  totalFindings: findings.length,
  confirmed,
  minor: findings.filter((f) => f.severity === 'minor'),
}
