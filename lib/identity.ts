import { nanoid } from "nanoid";
import { z } from "zod";

// T1.4 — Local anonymous identity (AC-6.1). On first use the app assigns the user an editable
// display name + color, persisted locally; this is the data source later fed to tldraw's
// `userPreferences` / `userInfo` so cursors and presence carry a stable name + color
// (ARCHITECTURE §3.1, §6). This module is pure logic only — it does NOT import tldraw or React and
// does NOT wire into the canvas; that mapping lands in Phase 2 (T2.1, BoardCanvas) and the
// cross-context presence proof in Phase 4 (AC-4.1).
//
// INTEGRATION SEAM (documented, not implemented here): `LocalIdentity` is intentionally a subset of
// tldraw's `TLUserPreferences` ({ id, name?, color?, ... }) so T2.1 can map a LocalIdentity straight
// onto userPreferences/userInfo with no reshaping.
//
// Design: a pure core operates on an injected `Storage`-shaped object (DOM getItem/setItem) so it is
// fully unit-testable in happy-dom without globals; thin browser wrappers default to
// `window.localStorage` and guard SSR / private-mode (storage absent or throwing) so the caller
// never sees an exception (CONVENTIONS §2: validate external input with Zod; no `any`).

// The 12 canonical tldraw cursor colors. Pinned from `@tldraw/editor`'s `USER_COLORS`
// (node_modules/@tldraw/editor/dist-esm/lib/config/TLUserPreferences.mjs — the array `getRandomColor`
// draws from for `defaultUserPreferences.color`). Constraining our palette to these exact values
// keeps Board cursors visually consistent with tldraw's own. CLAUDE.md warns tldraw APIs evolve:
// if tldraw bumps its palette, this is the single greppable place to update.
export const IDENTITY_COLORS = [
  "#FF802B",
  "#EC5E41",
  "#F2555A",
  "#F04F88",
  "#E34BA9",
  "#BD54C6",
  "#9D5BD2",
  "#7B66DC",
  "#02B1CC",
  "#11B3A3",
  "#39B178",
  "#55B467",
] as const;

export type IdentityColor = (typeof IDENTITY_COLORS)[number];

// nanoid() defaults to 21 chars; we mint ids at the same length as board ids (lib/boards/schema.ts)
// so identity ids are unguessable and consistently sized.
const IDENTITY_ID_LENGTH = 21;

// Upper bound on the editable display name — generous but bounded so a hostile/oversized value can
// never be persisted or pushed into presence (NFR-4).
const MAX_NAME_LENGTH = 80;

// Versioned key so a future breaking change to the identity shape can be a clean key bump rather
// than an in-place migration.
export const STORAGE_KEY = "board:identity:v1";

const nameSchema = z.string().trim().min(1).max(MAX_NAME_LENGTH);

// The persisted identity. `color` is constrained to the tldraw palette so an edit can never store an
// off-palette value; `id` is an unguessable, length-checked nanoid.
export const identitySchema = z.object({
  id: z
    .string()
    .length(IDENTITY_ID_LENGTH)
    .regex(/^[A-Za-z0-9_-]+$/),
  name: nameSchema,
  color: z.enum(IDENTITY_COLORS),
});

export type LocalIdentity = z.infer<typeof identitySchema>;

// The editable surface of an identity: name and color only. `id` is immutable.
export type IdentityPatch = Partial<Pick<LocalIdentity, "name" | "color">>;

// A friendly, short anonymous handle, e.g. "Anon-7Gk2". Random suffix keeps concurrent first-time
// users visually distinguishable before anyone edits their name.
function generateName(): string {
  return `Anon-${nanoid(4)}`;
}

function randomColor(): IdentityColor {
  // `IDENTITY_COLORS` is a non-empty `as const` tuple, so index 0 is always defined; the modulo
  // keeps the index in range. The fallback satisfies `noUncheckedIndexedAccess` without a cast.
  const index = Math.floor(Math.random() * IDENTITY_COLORS.length);
  return IDENTITY_COLORS[index] ?? IDENTITY_COLORS[0];
}

/** A fresh, valid identity. Each call yields a distinct id (and a random name + palette color). */
export function generateIdentity(): LocalIdentity {
  return {
    id: nanoid(IDENTITY_ID_LENGTH),
    name: generateName(),
    color: randomColor(),
  };
}

// ── Pure core (operates on an injected Storage; no globals) ──────────────────────────────────────

// `lib/` is imported by both server and client (RSC); `localStorage` is browser-only. Return `null`
// when there is no window (SSR / Node) or accessing localStorage throws (some privacy modes throw on
// access). Exported so the SSR/no-window and private-mode branches can be unit-tested directly,
// independent of the higher-level `getOrCreate`/`update` callers (AC-6.1 "safe to call anywhere").
export function browserStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Read and validate the persisted identity from `storage`.
 * Returns `null` (never throws) when nothing is stored, the JSON is unparseable, the value fails the
 * schema (corrupt/legacy), or the storage read itself throws (private mode / disabled storage).
 */
export function loadIdentity(storage: Storage): LocalIdentity | null {
  let raw: string | null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = identitySchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/**
 * Persist `identity` to `storage`. Swallows write failures (quota / private mode) so a failed
 * persist degrades to an in-memory-only identity rather than throwing to the caller.
 */
export function saveIdentity(storage: Storage, identity: LocalIdentity): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(identity));
  } catch {
    // Storage unavailable/full — keep the (already validated) identity in memory only.
  }
}

/**
 * Read the persisted identity, or — on first use / corrupt data — generate a fresh one and persist
 * it. Idempotent: once stored, subsequent calls return the same identity. Never throws.
 *
 * `storage` defaults to `window.localStorage` and is `null` under SSR / disabled storage, in which
 * case a generated (in-memory only) identity is returned — so this is safe to call anywhere. Tests
 * and non-default backends inject their own `Storage`.
 */
export function getOrCreateIdentity(storage: Storage | null = browserStorage()): LocalIdentity {
  if (storage === null) {
    return generateIdentity();
  }
  const existing = loadIdentity(storage);
  if (existing !== null) {
    return existing;
  }
  const fresh = generateIdentity();
  saveIdentity(storage, fresh);
  return fresh;
}

/**
 * Apply an editable patch (name and/or color) to the persisted identity, re-validate, persist, and
 * return the new value. `id` is immutable and cannot be changed via the patch. Throws if the patch
 * would produce an invalid identity (e.g. an off-palette color or an empty name) — in that case the
 * persisted identity is left untouched. With no storage (SSR / disabled) the edit is applied to a
 * freshly generated identity and returned without persisting.
 *
 * `storage` defaults to `window.localStorage` (and is `null` under SSR / disabled storage), so this
 * mirrors `getOrCreateIdentity` and is safe to call anywhere. Tests and non-default backends inject
 * their own `Storage`.
 */
export function updateIdentity(
  storage: Storage | null = browserStorage(),
  patch: IdentityPatch = {},
): LocalIdentity {
  const current = getOrCreateIdentity(storage);
  // Only name/color from the patch are honoured; id is always carried over from `current`.
  const next = identitySchema.parse({
    id: current.id,
    name: patch.name ?? current.name,
    color: patch.color ?? current.color,
  });
  if (storage !== null) {
    saveIdentity(storage, next);
  }
  return next;
}
