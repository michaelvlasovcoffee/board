import { z } from "zod";
import { boardIdSchema } from "@/lib/boards/schema";

// AC-1.2 / ARCHITECTURE §6 — "that user's known boards", client-side.
//
// Board ids are capability URLs: the unguessable id IS the only credential to a board (AC-6.2). A
// GLOBAL board directory would hand every id to everyone and defeat that model (ADR-0008). With no
// users table (capability-URL model), the only place a user's "known boards" can live is THIS
// browser: the set of board ids it has created or opened. We track them in localStorage and the
// /boards list fetches metadata for ONLY these ids.
//
// Pure, SSR-safe, framework-agnostic — mirrors lib/identity.ts: a core that operates on an injected
// `Storage` (unit-testable without globals) + thin browser wrappers that default to
// `window.localStorage`, guard SSR / private-mode, and never throw.

// Versioned key so a future shape change is a clean key bump, not an in-place migration.
export const KNOWN_STORAGE_KEY = "board:known:v1";

// Bound the list so a hostile or runaway client can't write an unbounded value (NFR-4). Kept equal
// to the API's per-request id cap (MAX_LIST_IDS in app/api/boards/route.ts) so the whole known list
// always fits in ONE list request — no board is silently dropped from /boards. Oldest entries beyond
// the cap are evicted (the list is most-recently-touched first); their capability links still work.
const MAX_KNOWN = 200;

// A stored value is an array of well-formed board ids (same shape as a real board id).
const knownListSchema = z.array(boardIdSchema);

// ── Pure core (operates on an injected Storage; no globals) ──────────────────────────────────────

/**
 * Read + validate the known-board-id list from `storage`. Never throws: returns `[]` when nothing is
 * stored, the JSON is unparseable, or the value fails the schema. Invalid individual entries are
 * dropped (a partially-corrupt array degrades gracefully rather than discarding everything).
 */
export function loadKnownBoardIds(storage: Storage): string[] {
  let raw: string | null;
  try {
    raw = storage.getItem(KNOWN_STORAGE_KEY);
  } catch {
    return [];
  }
  if (raw === null) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  // Keep only well-formed ids, preserving order and deduping.
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of parsed) {
    const result = boardIdSchema.safeParse(entry);
    if (result.success && !seen.has(result.data)) {
      seen.add(result.data);
      ids.push(result.data);
    }
  }
  return ids;
}

/** Persist `ids` (validated + capped) to `storage`. Swallows write failures (quota / private mode). */
export function saveKnownBoardIds(storage: Storage, ids: string[]): void {
  // Validate + dedupe + cap before writing so nothing malformed/oversized ever lands in storage.
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const id of ids) {
    const result = boardIdSchema.safeParse(id);
    if (result.success && !seen.has(result.data)) {
      seen.add(result.data);
      clean.push(result.data);
    }
    if (clean.length >= MAX_KNOWN) {
      break;
    }
  }
  // Final guard (defensive): the array schema must accept the cleaned list.
  const validated = knownListSchema.safeParse(clean);
  if (!validated.success) {
    return;
  }
  try {
    storage.setItem(KNOWN_STORAGE_KEY, JSON.stringify(validated.data));
  } catch {
    // Storage unavailable/full — degrade to no-op (the list stays whatever was last persisted).
  }
}

// ── Browser wrappers (SSR-safe; default to window.localStorage) ──────────────────────────────────

// `lib/` is imported by both server and client; `localStorage` is browser-only. Return `null` under
// SSR / Node or when accessing storage throws (some privacy modes), so callers never see an exception.
function browserStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The current user's known board ids, most-recently-touched first. `[]` under SSR / disabled storage. */
export function getKnownBoardIds(storage: Storage | null = browserStorage()): string[] {
  if (storage === null) {
    return [];
  }
  return loadKnownBoardIds(storage);
}

/**
 * Record a board id as known (created or opened), moving it to the front (most-recent). Idempotent +
 * deduping. Returns the new list. No-op returning `[]` under SSR / disabled storage. Malformed ids
 * are ignored.
 */
export function addKnownBoardId(id: string, storage: Storage | null = browserStorage()): string[] {
  if (storage === null || !boardIdSchema.safeParse(id).success) {
    return getKnownBoardIds(storage);
  }
  const next = [id, ...loadKnownBoardIds(storage).filter((existing) => existing !== id)];
  saveKnownBoardIds(storage, next);
  return loadKnownBoardIds(storage);
}

/** Forget a board id (e.g. after deleting it). Returns the new list. SSR-safe. */
export function removeKnownBoardId(
  id: string,
  storage: Storage | null = browserStorage(),
): string[] {
  if (storage === null) {
    return [];
  }
  const next = loadKnownBoardIds(storage).filter((existing) => existing !== id);
  saveKnownBoardIds(storage, next);
  return loadKnownBoardIds(storage);
}
