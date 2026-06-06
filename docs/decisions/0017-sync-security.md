# ADR-0017 — Sync handshake hardening (T5.1): four pure gates on the WS `/connect` upgrade — board existence, Origin allowlist, message/snapshot size bounds, per-IP rate limit

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T5.1)
**Relates to:** ADR-0007 (tldraw sync API; `noServer:true` upgrade we hook into), ADR-0011 (sync-store wiring; sync server is the only writer of canvas state), ADR-0001 (capability-URL threat model: the unguessable board id is the credential), ADR-0010 (persistence adapter we size-bound), ARCHITECTURE §6 "Hardening", PRD §5 NFR-4

## Context

T5.1 (Phase 5) hardens the WS sync handshake against **NFR-4 (Security)**. Before T5.1 the upgrade
handler (`server/sync-server.ts`) validated only the board-id **FORMAT** via `connectionPath`
(`boardIdSchema`). Four protections named by NFR-4 / ARCHITECTURE §6 were unenforced:

1. **Board existence** — a well-formed but nonexistent/deleted id still warmed a room.
2. **Origin allowlist** — WebSockets bypass the same-origin policy, so the live `useSync` connections
   shipped in T2.4 were cross-site-connectable: any page on the web could open a `useSync` socket to a
   victim's board (Phase 2 review note).
3. **Message/snapshot size bounds** — an oversized frame or snapshot was processed unbounded.
4. **Per-IP connection rate limit** — a single IP could open unlimited new connections.

## Decision

All four predicates live in a new **pure, DB-/ws-free** module `server/security.ts` (plus the
existence check in `server/rooms.ts`), so the LOGIC is covered by the `npm run verify` Vitest lane and
the live handshake is proven by Playwright (`e2e/sync-security.spec.ts`, CONVENTIONS §5). The upgrade
handler wires them in a deliberate ORDER: **Origin → rate-limit → format (existing) → existence →
upgrade**. Rationale: run the cheap, abuse-resistant checks first so a connection flood or a cross-site
page never reaches the one DB round-trip (existence) — defense AND load protection. **Origin runs
BEFORE the rate limiter** (review): both are cheap/no-DB, and putting Origin first means a cross-site
or forged-Origin flood is rejected (403) WITHOUT consuming the per-IP budget that legitimate same-IP
collaborators (behind one NAT/egress) share — only allowed-Origin (or non-browser) attempts count
toward the limit. The client IP is resolved up front for logging but budget is consumed only at the
rate-limit gate.

### 1. Board existence (sub-goal A)

`boardExists(db, id)` calls the existing `getBoard(db, id)` (`lib/boards/service.ts`) and admits only
when a row comes back; `boardExistsDefault(id)` binds the shared client, mirroring `defaultCreateRoom`
so `sync-server.ts` stays a thin entrypoint that never imports the raw `db`. An unknown/deleted id is
refused **404** and **no room is created** (the gate runs before `getOrCreateRoom`). **Uncached** for
the MVP: a positive cache would risk admitting a just-deleted board, and the lookup is one indexed PK
read behind the cheaper gates. A failed/slow lookup refuses the upgrade cleanly (`socket.destroy`),
never crashing the long-lived process (mirrors the room-init catch).

### 2. Origin allowlist (sub-goal B) — and the no-Origin policy

`isOriginAllowed(origin, allowed)` decides the cross-site defense. Policy:

- **A PRESENT `Origin` must exactly match** an allowlist entry (scheme + host + port), else **403** —
  including when the allowlist is empty (fail-closed for browser requests). Browsers **always** send
  `Origin` on a WS handshake and a cross-site page **cannot forge or suppress it**, so a present-but-
  disallowed Origin IS the browser cross-site vector and is rejected.
- **An ABSENT `Origin` is ALLOWED.** A missing Origin can only be **non-browser tooling** (server-to-
  server, raw `ws` probes, the existing e2e sync-server probes) — outside the cross-site threat model,
  which is specifically the browser vector that always carries Origin.

> **Residual (documented):** a non-browser client can suppress Origin to bypass the allowlist. This is
> acceptable for the MVP: the capability id is still required (ADR-0001), and the future signed
> join-token seam (PRD §6) is where stronger non-browser auth would land. We choose this over rejecting
> missing-Origin because the latter would break the legitimate non-browser tooling above for no gain
> against the actual (browser) threat.

Config: `ALLOWED_ORIGINS` (CSV, parsed by `parseAllowedOrigins`), defaulting to `http://localhost:3000`
for local dev so the `useSync` connections from the web app keep working out of the box.

### 3. Message / snapshot size bounds (sub-goal C)

**Two DISTINCT bounds, intentionally kept separate** — they guard different things and a single shared
value mis-sizes one of them (the Phase-2 review found exactly this regression). Each is a single source
of truth, asserted in one place (like `SNAPSHOT_DEBOUNCE_MS`):

- **Inbound WS frames — `MAX_WS_MESSAGE_BYTES = 8 MiB`.** Wired to the `ws` `WebSocketServer`
  `maxPayload` option, which rejects an oversize frame and auto-closes the socket (1009) **without
  crashing** the process. tldraw chunks client→server messages at ~1 MiB
  (`@tldraw/sync-core` `MAX_CLIENT_SENT_MESSAGE_SIZE_BYTES`), so a single live frame is well under
  this; the cap is the hostile-frame ceiling.
- **Snapshots — `MAX_SNAPSHOT_BYTES = 256 MiB`.** `saveSnapshot` refuses (throws, caught by the
  persister's `onError` — logged, never crashes) a snapshot whose JSON byte length exceeds *this*
  bound, so a pathological oversized payload never lands in Postgres. A snapshot is the **whole board
  serialized at once**, NOT a single frame: `BoardCanvas` uses tldraw's inline-base64 asset store, so
  every pasted image is embedded in the document and a legitimate board with a few images can total
  several MiB. Sizing the snapshot bound at the 8 MiB per-frame cap would have **silently frozen
  persistence** the moment such a board crossed it — the debounced save throws, the persister swallows
  it via `onError`, the eviction flush also catches-and-discards, and every later edit (including the
  images that pushed it over) is lost when the room is evicted, with no user-facing signal. The
  snapshot bound therefore sits **far above** realistic inline-asset totals; it is a backstop against a
  pathological/hostile snapshot, not a per-image limit.

Both bounds are set **well above** realistic MVP sizes so a legitimately large board's initial sync and
persistence are unaffected (AC-5.3/5.4 non-regression).

### 4. Per-IP connection rate limit (sub-goal D)

`ConnectionRateLimiter` is a pure **sliding-window** limiter keyed by client IP: at most `limit` new
connections per `windowMs` per IP, with independent budgets per IP and time read via `Date.now()` so
unit tests use fake timers (no wall-clock sleeps). The excess is refused **429**; a refused attempt is
not itself counted (a flood does not extend the penalty). Config: `SYNC_RATE_LIMIT` (default 120),
`SYNC_RATE_LIMIT_WINDOW_MS` (default 60000).

**Client IP & trusted-proxy stance.** `clientIpFromRequest` defaults to `socket.remoteAddress`. It
honors `x-forwarded-for` **ONLY** when `SYNC_TRUST_PROXY=1` — **off by default**: otherwise any client
could forge XFF and defeat the per-IP limit. When on, it takes the **RIGHTMOST** XFF entry, NOT the
first (review): each proxy APPENDS the address it received from, so for a single trusted hop the value
the proxy added — the real client IP — is the last entry, while leftmost entries are client-supplied and
forgeable. So `SYNC_TRUST_PROXY=1` is only safe behind **exactly one** trusted hop that appends XFF
(Railway/Render/Fly, ARCHITECTURE §7); for `n` trusted hops you'd take the `(n+1)`-th from the end.

### 5. Test strategy & the e2e rate-limit window

Pure predicates are unit-tested with tight numbers + fake timers (`tests/server/security.test.ts`);
existence is unit-tested against a mocked db (`tests/server/rooms.test.ts`); the save size-bound in
`tests/server/persistence.test.ts` (which also asserts an inline-base64 board over the per-frame cap but
under `MAX_SNAPSHOT_BYTES` still persists — the frozen-persistence regression guard). The live handshake
gates are proven in `e2e/sync-security.spec.ts`: existence (A), Origin (B), rate-limit (C), and the
inbound-frame bound (D — the `maxPayload` half has no unit-testable surface, being a library option, so
its only truth is live: an open socket sends a frame over `MAX_WS_MESSAGE_BYTES` and the server closes it
1009 without crashing).

The full e2e suite shares ONE sync-server process (hence one limiter) and all browser/`ws` traffic
shares `127.0.0.1`, so a long rate-limit window would let the busy multiplayer/presence/reconnect
suites accumulate and false-trip the limiter. The e2e `webServer` therefore sets a **short-window**
limit (`SYNC_RATE_LIMIT=30`, `SYNC_RATE_LIMIT_WINDOW_MS=1000`): the 1s window refills between specs, 30/s
is far above any single spec's socket burst, yet low enough that `sync-security.spec.ts` deterministically
drives PAST it in one back-to-back burst. `ALLOWED_ORIGINS` is set to the web-app origin so the real
`useSync` connections keep reaching OPEN. The existing `e2e/sync-server.spec.ts` now **creates the board
via the web API first** (so the existence gate admits it); its raw `ws` probes send no Origin (allowed).

## Consequences

- **NFR-4 met:** the sync server validates room id + existence, enforces an Origin/same-site allowlist,
  bounds message/snapshot size, and rate-limits per IP — all on the `/connect` handshake.
- **New env (all optional, safe defaults):** `ALLOWED_ORIGINS`, `SYNC_RATE_LIMIT`,
  `SYNC_RATE_LIMIT_WINDOW_MS`, `SYNC_TRUST_PROXY` (documented in `.env.example`).
- **Sync server stays the only writer of canvas state** (CONVENTIONS §7); the web app never imports
  `server/*`. The size-bound import flows `persistence.ts → security.ts` (both server-only).
- **Defense in depth at the client:** with existence enforced, an unknown id yields a fatal `useSync`
  close that surfaces in `<BoardCanvas>`'s existing error banner — not a crash. The board route already
  404s unknown ids (T1.5), so a real user does not hit this; it is the cross-site/ghost-id path that
  does. RECOVERABLE reconnect closes stay recoverable (reconnect.spec.ts unaffected).
- **Risk — tldraw/`ws` API drift (standing CLAUDE.md warning):** `maxPayload` is a stable `ws` option;
  if a future tldraw bump emits legitimately larger initial-sync frames, raise `MAX_WS_MESSAGE_BYTES`
  (one constant). The e2e gates turn red rather than false-green if a contract changes.
- **Gates:** `npm run verify` green (no new `any`, no disabled rules); `npm run verify:db` green;
  `npm run test:e2e` green (`docker compose up -d db` first — the existence gate needs Postgres).
