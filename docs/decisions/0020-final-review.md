# ADR-0020 — Final cumulative adversarial review (T6.2): CSRF posture of the mutating boards API resolved as safe-by-construction

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T6.2)
**Relates to:** ADR-0001 (capability-URL threat model — the unguessable board id is the only credential), ADR-0008 (client-scoped known boards — why there is no global board directory and no users table), ADR-0017 (sync-security: the WS `/connect` Origin allowlist — the *other* half of NFR-4), PRD §5 NFR-4 (security: "API routes are CSRF-safe"), PRD §6 (Definition of MVP done — the Phase 6 exit gate)

## Context

T6.2 is the final, full adversarial review of the cumulative diff (scaffold `22f2dde` → `main`,
111 files / ~20k insertions, including the then-uncommitted T6.1 release docs in the working tree)
before the Phase 6 exit gate (PRD §6). It is a review-and-fix gate, not a feature: it claims no new
product AC of its own and re-validates the entire existing AC surface (AC-1.* … AC-6.*, NFR-1..7)
one last time, landing fixes only for confirmed findings.

Both lenses required by the task were run over the cumulative diff: the `/code-review` skill (high
effort — 7 finder angles × up to 6 candidates → verify) and the `review` workflow's correctness /
security / ac-coverage / simplicity lenses. Every blocking candidate went through the find→refute
step to kill false positives.

### Review outcome

The codebase entered the review already green and well-tested: `npm run verify` 260 Vitest pass /
27 DB-gated skip, typecheck clean, Biome clean; `verify:db` and the 41-spec Playwright suite green
(Phase-5 close). The library-provided behaviors (tldraw reconnect/convergence/cursors/selection
bounds — ADR-0012..0016) are verification-only by design and were NOT re-implemented in app code
(refuted as false positives where a lens flagged "missing app code").

**One substantive finding survived find→refute:** the source comment in `app/api/boards/route.ts`
documented that explicit `Origin`/same-site enforcement on the **mutating** API routes
(POST/PATCH/DELETE) was "deferred to Phase 5 / NFR-4 (T5.1)". But T5.1 only added the Origin
allowlist to the **WS `/connect` handshake** (ADR-0017), never to the HTTP boards routes. Phase 5 is
closed, so this was a deferral whose owner phase had passed, leaving NFR-4's clause "API routes are
CSRF-safe" with a dangling, unresolved promise in shipped code. The Phase 6 exit gate requires this
to be explicitly resolved, not left as a stale TODO.

## Decision

**The mutating `/api/boards` routes (POST, PATCH, DELETE) are CSRF-safe BY CONSTRUCTION. No
`Origin`/same-site gate is added.**

Reasoning:

1. **There is no ambient credential to ride.** Classic CSRF works by tricking a victim's browser into
   issuing a cross-site request that *auto-attaches* the victim's ambient credentials (a session
   cookie, HTTP auth). This app has **none** — no auth, no cookies, no sessions, no users table
   (capability-URL model, ADR-0001/0008; confirmed by a tree-wide grep: the only "session" matches
   are the unrelated tldraw WS room session and prose). A forged cross-site POST/PATCH/DELETE
   therefore carries nothing it couldn't already send, and authenticates *as nobody*.

2. **The real secret is the unguessable board id**, and it travels only in the URL path the holder
   controls (`/api/boards/<id>`), never in an ambient cookie a browser would attach automatically.
   A cross-site page that does not already know a board's 21-char nanoid cannot target it; one that
   does know it already holds the capability. So a mutation gated on the id is gated on a secret CSRF
   cannot supply.

3. **An Origin gate would buy nothing and cost something.** Adding a same-site/Origin allowlist to
   the HTTP routes (mirroring the WS handshake) would not close any real hole — there is no credential
   to protect — while it *would* risk breaking the app's own same-origin fetches (`BoardHeader`,
   `BoardsView`) and any legitimate cross-origin tooling, and add a config surface (`ALLOWED_ORIGINS`
   for HTTP) that can silently 403 the whole app on a deploy typo.

### Why this differs from the WS handshake (ADR-0017), which DID add an Origin allowlist

The WS `/connect` Origin check is not a CSRF control — it is a **cross-site-WebSocket-connect**
control. WebSockets bypass the same-origin policy entirely: any page on the web can open a *live,
long-lived* `useSync` socket to a victim's board id and stream/observe canvas state. There is no
cookie there either, but the threat is different (live read/write access to a known board over a
persistent socket, not a one-shot credentialed mutation), and the mitigation (refuse a present-but-
disallowed browser Origin) is cheap and does not break the app (the allowlist includes the web
origin). The HTTP mutation routes have neither that persistent-socket exposure nor any credential,
so the same gate is unwarranted there.

## Consequences

- The CSRF posture is now **locked by executable tests** so it cannot silently regress
  (`tests/boards/api.route.test.ts`, new `describe` block):
  - **No mutating route sets `Set-Cookie`** (POST/PATCH/DELETE) — proves there is no ambient
    credential to *mint*. Confirmed a REAL gate: injecting a `Set-Cookie` into a handler turns it RED.
  - **The mutation outcome is independent of a forged request `Cookie`** (status + service call
    identical with the forged cookie present) — proves there is no ambient credential to *ride*. The
    day someone adds cookie-based authz, this goes RED and forces the Origin question to be reopened.
  - **`Origin`-independence is also asserted** (POST + PATCH): a forged cross-site `Origin` set via
    `headers.set("origin", …)` is observable to the handler, and the mutation outcome is unchanged — so
    a route that added a same-site/Origin gate would turn these RED. (CORRECTION, Phase 6 review: an
    earlier draft of this ADR claimed an `Origin` assertion was impossible because happy-dom "strips"
    Origin. That is only true for the CONSTRUCTOR `headers` init path; `headers.set(…)` after
    construction is **retained and observable** — the *exact same* mechanism already used for the forged
    `Cookie`. The original draft's "false gate" experiment had set Origin via the constructor init, which
    is why it appeared untestable. Origin-independence is now covered, and the rationale corrected.)
  - **Important happy-dom subtlety:** `Cookie` (and `Origin`) is a forbidden header name
    *too*, so it is stripped by the same constructor path — an early version of the cookie-independence
    tests passed the cookie via the `Request` `headers` init and was therefore the **same vacuous
    false gate** (the cookie never reached the handler; the test could not go RED on a cookie-riding
    route). The fix sets the cookie **after** construction via `request.headers.set("cookie", …)`,
    which happy-dom *does* retain (`get("cookie")` is then non-null). Each cookie-independence test now
    asserts that precondition (the forged cookie is observable) before asserting the route ignores it,
    so the gate is genuinely real — verified by injecting a cookie-riding branch into `POST`
    (`return 403 on session=`), which turns the test RED (`expected 403 to be 201`). The no-Set-Cookie
    + (now genuinely observable) cookie-independence pair is the honest, robust form of the guarantee.
- The stale "deferred to T5.1" comments in `app/api/boards/route.ts` and `app/api/boards/[id]/route.ts`
  are replaced with a note pointing at this ADR and the locking tests.
- **No production behavior changed.** This task is, in net effect, a verification-and-documentation
  close (consistent with prior verification-only tasks T3.1/T4.1/T5.2): the routes were already
  CSRF-safe by construction; T6.2 confirms it, locks it with tests, and records the decision.

## Full-surface re-validation (NFR-4 focal, all AC re-checked)

- **NFR-4 (security):** board ids are unguessable (≥21-char nanoid, `lib/boards/schema.ts`); the sync
  server validates room id FORMAT + EXISTENCE and enforces the Origin allowlist, per-IP rate limit
  (with `sweep()` bound), and the two distinct size bounds (frame + snapshot) on the WS handshake
  (ADR-0017); no secrets reach the client (server-only modules never imported by `'use client'`; the
  logger never emits stacks); and the mutating API routes are CSRF-safe by construction (this ADR).
- **AC-1.* (board lifecycle), AC-2.* (canvas editing), AC-3.* (multiplayer + reconnect), AC-4.*
  (presence), AC-5.* (persistence + last-leave + restart), AC-6.* (identity + capability share):** all
  remain covered by the standing Vitest + Playwright suites; the review surfaced no defect in them.
  The library-provided realtime guarantees stay verification-only (ADR-0012..0016) — no duplicating
  app code was added.

The literal latency/throughput NFRs (NFR-1 <200ms, NFR-2 ≥10 concurrent) are intentionally NOT
asserted here — that is T6.3's job (consistent with ADR-0012's deferral of hard latency bounds).
