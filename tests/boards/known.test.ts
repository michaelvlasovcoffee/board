import { beforeEach, describe, expect, it } from "vitest";
import {
  addKnownBoardId,
  getKnownBoardIds,
  KNOWN_STORAGE_KEY,
  loadKnownBoardIds,
  removeKnownBoardId,
  saveKnownBoardIds,
} from "@/lib/boards/known";

// AC-1.2 — the board list is scoped to "that user's KNOWN boards" (the ids this browser created or
// opened), NOT a global directory. With the capability-URL model (no users table, ARCHITECTURE §6)
// the only place "known" can live is the client. This pins that pure logic. Mirrors the injected-
// Storage testing pattern of lib/identity.ts (no real localStorage needed).

// A minimal in-memory Storage stub (happy-dom has localStorage, but an explicit stub keeps these
// tests independent of any global and lets us simulate throwing/private-mode storage).
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => map.delete(k),
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

const ID_A = "aaaaaaaaaaaaaaaaaaaaa"; // 21 chars, url-safe
const ID_B = "bbbbbbbbbbbbbbbbbbbbb";
const ID_C = "ccccccccccccccccccccc";

describe("known boards storage", () => {
  let storage: Storage;
  beforeEach(() => {
    storage = memoryStorage();
  });

  it("returns [] when nothing is stored", () => {
    expect(loadKnownBoardIds(storage)).toEqual([]);
  });

  it("adds ids most-recently-touched first and persists them", () => {
    addKnownBoardId(ID_A, storage);
    addKnownBoardId(ID_B, storage);
    expect(getKnownBoardIds(storage)).toEqual([ID_B, ID_A]);
    // Persisted under the versioned key.
    expect(storage.getItem(KNOWN_STORAGE_KEY)).not.toBeNull();
  });

  it("dedupes: re-adding an existing id moves it to the front without duplicating", () => {
    addKnownBoardId(ID_A, storage);
    addKnownBoardId(ID_B, storage);
    addKnownBoardId(ID_A, storage);
    expect(getKnownBoardIds(storage)).toEqual([ID_A, ID_B]);
  });

  it("removes an id and leaves the rest in order", () => {
    addKnownBoardId(ID_A, storage);
    addKnownBoardId(ID_B, storage);
    addKnownBoardId(ID_C, storage);
    removeKnownBoardId(ID_B, storage);
    expect(getKnownBoardIds(storage)).toEqual([ID_C, ID_A]);
  });

  it("ignores malformed ids on add (NFR-4: never persist hostile/oversized values)", () => {
    addKnownBoardId("not-a-valid-id", storage);
    addKnownBoardId("", storage);
    expect(getKnownBoardIds(storage)).toEqual([]);
  });

  it("recovers from corrupt stored JSON by treating it as empty", () => {
    storage.setItem(KNOWN_STORAGE_KEY, "{not json");
    expect(loadKnownBoardIds(storage)).toEqual([]);
  });

  it("drops invalid entries from a partially-corrupt stored array", () => {
    saveKnownBoardIds(storage, [ID_A, "bad", ID_B] as string[]);
    // saveKnownBoardIds validates, so the bad entry never persists.
    expect(loadKnownBoardIds(storage)).toEqual([ID_A, ID_B]);
  });

  it("getKnownBoardIds returns [] under SSR (no window) instead of throwing", () => {
    // Passing null storage simulates the SSR / disabled-storage path.
    expect(getKnownBoardIds(null)).toEqual([]);
    expect(addKnownBoardId(ID_A, null)).toEqual([]);
    expect(removeKnownBoardId(ID_A, null)).toEqual([]);
  });
});
