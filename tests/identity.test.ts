import { afterEach, describe, expect, it, vi } from "vitest";
import {
  browserStorage,
  generateIdentity,
  getOrCreateIdentity,
  IDENTITY_COLORS,
  type IdentityColor,
  identitySchema,
  type LocalIdentity,
  loadIdentity,
  STORAGE_KEY,
  saveIdentity,
  updateIdentity,
} from "@/lib/identity";

// T1.4 — pure unit tests for the local anonymous identity source (AC-6.1: assign an editable
// display name + color on first use, persisted locally, later fed to tldraw cursors/presence).
// Storage is injected (an in-memory stub mirroring the DOM Storage shape) so the core is fully
// unit-testable in the fast `verify` lane with no globals — same discipline as format.test.ts.

// A minimal in-memory implementation of the DOM `Storage` getItem/setItem contract.
function memoryStorage(seed?: Record<string, string>): Storage {
  const map = new Map<string, string>(Object.entries(seed ?? {}));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    get length() {
      return map.size;
    },
  };
}

// A Storage whose getItem/setItem always throw — simulates private-mode / disabled storage so we
// can assert the wrappers degrade gracefully rather than propagating the error to the caller.
function throwingStorage(): Storage {
  const fail = () => {
    throw new Error("storage unavailable");
  };
  return {
    getItem: fail,
    setItem: fail,
    removeItem: fail,
    clear: fail,
    key: fail,
    get length(): number {
      return fail();
    },
  };
}

describe("identitySchema + IDENTITY_COLORS", () => {
  it("exposes exactly the 12 canonical tldraw cursor colors", () => {
    expect(IDENTITY_COLORS).toHaveLength(12);
    for (const color of IDENTITY_COLORS) {
      expect(color).toMatch(/^#[0-9A-F]{6}$/);
    }
    // Pin a couple of representative values so a tldraw palette drift fails loudly.
    expect(IDENTITY_COLORS).toContain("#02B1CC");
    expect(IDENTITY_COLORS).toContain("#FF802B");
  });

  it("validates a well-formed identity and rejects an off-palette color", () => {
    const ok: LocalIdentity = { id: "x".repeat(21), name: "Ada", color: IDENTITY_COLORS[0] };
    expect(identitySchema.safeParse(ok).success).toBe(true);
    expect(identitySchema.safeParse({ id: ok.id, name: "Ada", color: "#123456" }).success).toBe(
      false,
    );
    expect(identitySchema.safeParse({ id: ok.id, name: "", color: ok.color }).success).toBe(false);
  });
});

describe("generateIdentity", () => {
  it("yields a valid identity with a nanoid id and a palette color", () => {
    const identity = generateIdentity();
    expect(identitySchema.safeParse(identity).success).toBe(true);
    expect(identity.id.length).toBeGreaterThanOrEqual(21);
    expect(identity.name.length).toBeGreaterThan(0);
    expect(IDENTITY_COLORS).toContain(identity.color);
  });

  it("produces distinct ids across calls", () => {
    const ids = new Set(Array.from({ length: 50 }, () => generateIdentity().id));
    expect(ids.size).toBe(50);
  });
});

describe("getOrCreateIdentity (first use)", () => {
  it("creates and persists a fresh valid identity on empty storage", () => {
    const storage = memoryStorage();
    const identity = getOrCreateIdentity(storage);

    expect(identitySchema.safeParse(identity).success).toBe(true);
    expect(identity.id.length).toBeGreaterThanOrEqual(21);
    expect(identity.name.length).toBeGreaterThan(0);
    expect(IDENTITY_COLORS).toContain(identity.color);

    // It was written to storage under the canonical key, and that JSON re-validates.
    const raw = storage.getItem(STORAGE_KEY);
    expect(raw).not.toBeNull();
    expect(identitySchema.safeParse(JSON.parse(raw as string)).success).toBe(true);
  });

  it("is idempotent: a second call returns the same id/name/color", () => {
    const storage = memoryStorage();
    const first = getOrCreateIdentity(storage);
    const second = getOrCreateIdentity(storage);
    expect(second).toEqual(first);
  });
});

describe("updateIdentity (editable name + color, immutable id)", () => {
  it("persists an edited name and keeps the same id", () => {
    const storage = memoryStorage();
    const original = getOrCreateIdentity(storage);

    const updated = updateIdentity(storage, { name: "Ada" });
    expect(updated.name).toBe("Ada");
    expect(updated.id).toBe(original.id);

    // Reloading from storage reflects the edit.
    expect(loadIdentity(storage)?.name).toBe("Ada");
  });

  it("persists an edited palette color and keeps the same id", () => {
    const storage = memoryStorage();
    const original = getOrCreateIdentity(storage);
    const target = IDENTITY_COLORS.find((c) => c !== original.color) ?? IDENTITY_COLORS[0];

    const updated = updateIdentity(storage, { color: target });
    expect(updated.color).toBe(target);
    expect(updated.id).toBe(original.id);
    expect(loadIdentity(storage)?.color).toBe(target);
  });

  it("rejects an off-palette color without changing the persisted identity", () => {
    const storage = memoryStorage();
    const original = getOrCreateIdentity(storage);

    // The patch type already excludes off-palette colors at compile time; this asserts the runtime
    // Zod guard for values arriving via untyped boundaries (e.g. a color picker / JSON input).
    expect(() =>
      updateIdentity(storage, { color: "#123456" } as unknown as { color: IdentityColor }),
    ).toThrow();
    // Storage is untouched: id, name, and color all unchanged.
    expect(loadIdentity(storage)).toEqual(original);
  });

  it("never lets id be overwritten via a patch", () => {
    const storage = memoryStorage();
    const original = getOrCreateIdentity(storage);
    // @ts-expect-error id is intentionally not part of the patch surface.
    const updated = updateIdentity(storage, { id: "hacked", name: "Bob" });
    expect(updated.id).toBe(original.id);
    expect(updated.name).toBe("Bob");
  });
});

describe("corrupt / legacy data", () => {
  it("regenerates a fresh identity when stored JSON is unparseable", () => {
    const storage = memoryStorage({ [STORAGE_KEY]: "}{ not json" });
    const identity = getOrCreateIdentity(storage);
    expect(identitySchema.safeParse(identity).success).toBe(true);
    // Storage was overwritten with the fresh, valid identity.
    expect(JSON.parse(storage.getItem(STORAGE_KEY) as string)).toEqual(identity);
  });

  it("regenerates when stored value fails the schema", () => {
    const storage = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({ id: "short", name: "", color: "#000000" }),
    });
    const identity = getOrCreateIdentity(storage);
    expect(identitySchema.safeParse(identity).success).toBe(true);
    expect(identity.id).not.toBe("short");
  });

  it("loadIdentity returns null for corrupt data without throwing", () => {
    const storage = memoryStorage({ [STORAGE_KEY]: "not json" });
    expect(loadIdentity(storage)).toBeNull();
  });
});

describe("SSR / unavailable-storage safety", () => {
  // happy-dom (vitest.config.ts) provides a real, working `window.localStorage`, so the default
  // (no-argument) paths normally take the real-storage branch. The tests below remove or sabotage
  // the `window` global to drive browserStorage()'s SSR / private-mode branches; vi.unstubAllGlobals
  // restores the real happy-dom `window` after each so later suites are unaffected.
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("browserStorage() (default-storage resolver)", () => {
    it("returns the real window.localStorage when a window with working storage is present", () => {
      // happy-dom's default: window exists and localStorage works → real storage handle, not null.
      const storage = browserStorage();
      expect(storage).not.toBeNull();
      expect(storage).toBe(window.localStorage);
    });

    it("returns null in the SSR / no-window branch (typeof window === 'undefined')", () => {
      // Remove the `window` global so `typeof window === "undefined"` is true. This is the exact
      // branch AC-6.1's "safe to call anywhere (SSR)" promise rests on; previously it had no test.
      vi.stubGlobal("window", undefined);
      expect(typeof window).toBe("undefined");
      expect(browserStorage()).toBeNull();
    });

    it("returns null when window is present but localStorage access throws (private mode)", () => {
      // Distinct from the SSR branch: window exists, but reading `.localStorage` throws (some
      // privacy modes). The try/catch must swallow it and return null rather than propagate.
      vi.stubGlobal("window", {
        get localStorage(): Storage {
          throw new Error("localStorage blocked");
        },
      });
      expect(typeof window).not.toBe("undefined");
      expect(browserStorage()).toBeNull();
    });
  });

  it("getOrCreateIdentity returns a generated identity when storage throws", () => {
    const identity = getOrCreateIdentity(throwingStorage());
    expect(identitySchema.safeParse(identity).success).toBe(true);
  });

  it("getOrCreateIdentity() (no arg) is SSR-safe and returns a valid identity with no window", () => {
    // End-to-end through the default resolver: with `window` undefined, browserStorage() returns
    // null, so getOrCreateIdentity() generates an in-memory-only identity and never throws.
    vi.stubGlobal("window", undefined);
    let identity: LocalIdentity | undefined;
    expect(() => {
      identity = getOrCreateIdentity();
    }).not.toThrow();
    expect(identitySchema.safeParse(identity).success).toBe(true);
  });

  it("updateIdentity() (no arg) is SSR-safe: applies the patch in-memory with no window", () => {
    // The editable path must also be SSR-safe via the default resolver: with no window the edit is
    // applied to a fresh in-memory identity and returned, never throwing.
    vi.stubGlobal("window", undefined);
    const updated = updateIdentity(undefined, { name: "Grace" });
    expect(updated.name).toBe("Grace");
    expect(identitySchema.safeParse(updated).success).toBe(true);
  });

  it("saveIdentity swallows storage write failures", () => {
    const identity = generateIdentity();
    expect(() => saveIdentity(throwingStorage(), identity)).not.toThrow();
  });
});
