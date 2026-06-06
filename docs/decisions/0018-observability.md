# ADR-0018 — Sync-server observability (T5.3): structured NDJSON logs for the named event classes + the unchanged `/healthz` liveness contract

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T5.3)
**Relates to:** ADR-0001 (capability-URL threat model — the board id is the credential, hence loggable; secrets are not), ADR-0007 (the `noServer:true` upgrade we log around), ADR-0010 (persistence adapter whose save success/failure we now log), ADR-0017 (the handshake gates whose refusals we now log structurally), ARCHITECTURE §1/§7 (two-process topology; sync server is the only writer of canvas state), PRD §5 NFR-6

## Context

NFR-6 (Observability) requires the **sync server** to "emit structured logs (connect/disconnect,
persist success/failure, errors) and expose a `/healthz` endpoint." `/healthz` already existed and is
proven live (T0.7/T2.2, `e2e/sync-server.spec.ts`, `e2e/smoke.spec.ts`). The gap was **logging**: it
was ad-hoc `console.log/warn/error` with values **interpolated into free-text strings** scattered
across `server/sync-server.ts` (9 call sites) and the persister's `onError` in `server/rooms.ts` — not
machine-parseable, and the **persist-success** half was never logged at all (only failures were).

NFR-6 is an **NFR, not an EARS `AC-*`**, so unlike other phases there is no single Playwright
two-context "truth." The temptation is a false-green "logs are nice" change. We therefore make the
log-emission **LOGIC** unit-testable (the gate) and keep `/healthz` proven live in e2e.

## Decision

### 1. One pure, injectable logger module — `server/logger.ts`

`createLogger({ stdout?, stderr?, level? })` returns `{ debug, info, warn, error }`. Each call emits
**one newline-delimited JSON (NDJSON) record** — `{ ts, level, event, ...fields }` — to a sink:

- **NDJSON, one object per line.** `JSON.stringify` of a flat object; the line contains no embedded
  newline, so any log pipeline can split on `\n` and `JSON.parse` each line. Default sinks append the
  trailing `\n` and write to **process.stdout (info/debug) / process.stderr (warn/error)** so a
  collector can split signal from noise. The 12-factor stance: log to the streams, let the platform
  ship them (no log-file/rotation/shipping code in the app — that is out of scope, see §5).
- **A stable `event` key + discrete fields.** Every record names its event (`connect`, `disconnect`,
  `snapshot_saved`, `snapshot_save_failed`, `listening`, `rate_limited`, `origin_rejected`,
  `board_unknown`, `existence_check_failed`, `room_init_failed`, `upgrade_failed`) and carries its
  values as **separate JSON fields** (`boardId`, `sessionId`, `ip`, `error`, `port`, `origin`) — NOT
  interpolated into a message string. This is the whole point of "structured": you can filter/aggregate
  on `event` and `boardId` without regex-parsing prose.
- **Injectable sinks.** The sinks are constructor options, so the `npm run verify` Vitest lane asserts
  on **captured records** (a fake write function / captured array), not real process output —
  `tests/server/logger.test.ts`. happy-dom can't run the ws/http server, so the endpoint half stays e2e.
- **Level gating via `SYNC_LOG_LEVEL`** (default `info`): records below the threshold are dropped
  (`debug` is suppressed at `info`). One env, safe default, documented in `.env.example`.

### 2. Route every existing sync-server call site through it

The 9 `console.*` calls in `server/sync-server.ts` and the persister's `onError` in `server/rooms.ts`
are replaced with named logger events carrying discrete fields — **same events at the same call sites**,
no control-flow change. The process constructs **one logger** at start and threads it into the
`RoomRegistry`, which hands it to each room factory so the **persister's** logs carry the `boardId`.

### 3. The persist-**success** half (the previously-missing signal)

`createSnapshotPersister` gains an optional `onSuccess` hook alongside `onError`. `createPersistentRoom`
wires `onSuccess → logger.info("snapshot_saved", { boardId })` and
`onError → logger.error("snapshot_save_failed", { boardId, error })`. **Crucially, neither hook alters
control flow** (the T5.2 durability barrier must stay intact): `onSuccess` runs **after** the write
settles (it never delays or awaits inside the save), and **both** the hook invocations and the log
sink are wrapped so a throw can never escape into the fire-and-forget debounce timer or the eviction
`flush()` and crash the long-lived process.

> **Update (T5.3 review fix):** the eviction `flush()` path now ALSO routes its final-save rejection
> through `onError` (`await runSave().catch((err) => onError?.(err))`). The original T5.2 design
> swallowed it (`.catch(() => {})`) on the reasoning that "the injected save owns its own logging", but
> that left the **single most consequential persist — the last-user-leave / room-eviction write —
> failing INVISIBLY**, defeating NFR-6 on exactly the path that matters most (a board deleted
> mid-session → FK violation on the final UPSERT would lose the user's last edits with no
> `snapshot_save_failed` record). Routing through `onError` keeps the T5.2 durability barrier intact:
> `onError` is a side-effect-only logging hook that never alters control flow, and the rejection is
> still swallowed AFTER logging so `flush()` always resolves (the eviction path never rejects / crashes
> the long-lived process). So `snapshot_save_failed` now fires from **both** the debounce-timer path
> AND the eviction `flush()` path; the failure unit test (`persistence.test.ts`) and the DB-gated
> integration test (`rooms.int.test.ts`) each drive both paths.

### 4. `/healthz` body stays the literal `ok`

NFR-6's endpoint half is unchanged. `e2e/smoke.spec.ts` and `e2e/sync-server.spec.ts` assert
`body === "ok"`; enriching it to JSON would break them for no NFR-6 benefit. We keep the body literally
`ok` (regression-guarded) and add a guard that an unknown route still 404s (routing unchanged).

### 5. No-secrets policy (and the one borderline field: `ip`)

A record carries **only** the explicit fields the caller passes plus `{ ts, level, event }`. The logger
**never auto-dumps `process.env`**, and an `Error` field is serialized to its **`.message` only** —
**never its stack** (a stack can embed file paths / a `DATABASE_URL` connection string). Unit tests
assert no `DATABASE_URL` / `postgres://` / `at ` stack frame ever appears in a line. Logging the client
**`ip`** (on `rate_limited` / `origin_rejected` / `board_unknown`) is borderline PII but acceptable for
an MVP observability NFR and consistent with the prior `console.warn(ip)` calls; it is the operational
signal for abuse triage. No redaction layer is added (out of scope).

### Scope (what we did NOT build)

NFR-6 asks for **structured logs + `/healthz`** only. **No** `/metrics` route, request tracing,
log shipping/rotation, or a metrics backend (none are in the PRD; deferred). This is a thin logger plus
routing the existing call sites.

## Consequences

- **NFR-6 met:** the sync server emits structured `{ ts, level, event, ... }` records for
  connect/disconnect, persist **success+failure**, and the error/refusal paths, and still exposes
  `/healthz` (200 `ok`).
- **New env (optional, safe default):** `SYNC_LOG_LEVEL` (default `info`), documented in `.env.example`.
- **The verify lane is the gate for the LOGIC** (`tests/server/logger.test.ts` — record shape, single-
  line round-trip, level gating, stdout/stderr routing, Error→message, no-secret leakage; plus the
  persist success/failure hooks in `tests/server/persistence.test.ts` and the routed-through-logger
  assertions in the DB-gated `tests/server/rooms.int.test.ts`). `/healthz` + the 404-route guard stay
  proven live in `e2e/sync-server.spec.ts`.
- **Durability untouched:** logging is additive and side-effect-only; the T5.1/T5.2 control flow
  (handshake gates, `flush()` barrier, `onError`-never-throws) is unchanged. `verify`, `verify:db`, and
  the sync-server/smoke e2e specs are all green.
- **The web app never imports `server/logger.ts`** (CONVENTIONS §4/§7); it is server-only, like the rest
  of `server/*`.
