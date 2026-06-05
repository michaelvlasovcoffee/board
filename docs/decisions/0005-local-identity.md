# ADR-0005 — Local identity: storage, palette constraint & SSR-safe seams

**Status:** Accepted · **Date:** 2026-06-06 · **Deciders:** autonomous build (T1.4)

## Context

T1.4 delivers AC-6.1: on first use the app assigns the user an editable display name + color,
persisted locally, later used for their cursor and presence. This is a `[P]` Phase-1 task — a pure,
framework-agnostic module (`lib/identity.ts`). It is the data source that Phase 2 (T2.1,
`<BoardCanvas>`) feeds into tldraw's `userPreferences` / `userInfo`, and that Phase 4 (AC-4.1)
proves cross-context. T1.4 itself does **not** import tldraw or React and does **not** wire into the
canvas — that is later-phase scope.

Three choices needed pinning before coding.

## Decision

### 1. Persistence: `localStorage`, not a cookie
The identity is purely client-side presentation state (name + cursor color); the server never needs
it for board metadata CRUD (ADR-0004) and the sync server gets presence ephemerally at runtime
(ARCHITECTURE §3.1). A cookie would ship the value on every request for no benefit and complicate
SSR. We persist to `window.localStorage` under a **versioned key** `board:identity:v1`, so a future
breaking shape change is a clean key bump rather than an in-place migration.

### 2. Color is constrained to tldraw's 12-color cursor palette
`IDENTITY_COLORS` is the exact `USER_COLORS` array tldraw's `getRandomColor()` draws from for
`defaultUserPreferences.color`
(`node_modules/@tldraw/editor/.../config/TLUserPreferences.mjs`). Constraining our palette to these
values means Board cursors match tldraw's own look, and the Zod schema (`color: z.enum(IDENTITY_COLORS)`)
**rejects** any off-palette color on edit — there is no silent normalization. CLAUDE.md warns tldraw
APIs evolve, so the array is pinned in one greppable place with a source comment; a tldraw palette
bump is a single-line update.

### 3. Injectable `Storage` + SSR-safe wrappers (the "never throw to the caller" rule)
`lib/` is imported by both server and client (RSC), but `localStorage` is browser-only and can throw
in private/disabled-storage modes. The module is split:
- A **pure core** operating on the DOM `Storage` getItem/setItem shape, fully unit-testable in
  happy-dom with an injected in-memory stub (mirrors `lib/boards/format.ts`'s injected-`now`
  discipline). `loadIdentity(storage)` returns `null` (never throws) on missing / unparseable /
  schema-failing / read-throwing storage; `saveIdentity(storage, identity)` swallows write failures.
- Thin entry points `getOrCreateIdentity(storage?)` and `updateIdentity(storage, patch)` default
  `storage` to `window.localStorage`, guard `typeof window === "undefined"` and try/catch the
  localStorage access, and degrade to a **generated in-memory** identity when storage is absent —
  so the call is safe from any environment and never throws.

`id` is an unguessable `nanoid(21)` (same length as board ids, ADR-0004) and is **immutable**: the
editable surface is `IdentityPatch = Partial<Pick<LocalIdentity, "name" | "color">>`, so `id` is
structurally excluded from edits and always carried over. Corrupt / legacy stored values cause
`getOrCreateIdentity` to regenerate and overwrite, never to throw.

### Integration seam (documented, not built here)
`LocalIdentity` (`{ id, name, color }`) is intentionally a subset of tldraw's `TLUserPreferences`
({ id, name?, color?, ... }), so T2.1 maps a LocalIdentity straight onto `userPreferences` /
`userInfo` with no reshaping. Noted in the file header and the ROADMAP T1.4 note so it is reused
without rework.

## Consequences

- AC-6.1's persisted + editable identity source is covered by 16 Vitest cases in the always-on
  `verify` lane (first-use, idempotency, editable name/color, immutable id, off-palette rejection,
  corrupt/legacy regeneration, SSR/throwing-storage safety). Randomness is asserted by
  membership/shape, never exact values, to avoid flakiness.
- No new dependencies: only `nanoid` + `zod` (already deps) and the DOM `Storage` API.
- The "used for cursor and presence" half of AC-6.1 is realized in Phase 2 (mapping to
  userPreferences) and proven in Phase 4 (cross-context presence, AC-4.1); T1.4 delivers the
  persisted, editable, tldraw-compatible identity that those phases consume.
- A tldraw palette change is the one foreseeable maintenance point; it is isolated to
  `IDENTITY_COLORS` with a pinned source reference.
