import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConnectionRateLimiter,
  clientIpFromRequest,
  isOriginAllowed,
  MAX_SNAPSHOT_BYTES,
  MAX_WS_MESSAGE_BYTES,
  parseAllowedOrigins,
  snapshotByteLength,
  snapshotWithinBounds,
} from "@/server/security";

// T5.1 — the pure, unit-testable core of the sync-server security gates (NFR-4). Each predicate is
// DB-/ws-free so the `npm run verify` lane covers the LOGIC; the live WS handshake is proven by
// Playwright (e2e/sync-security.spec.ts). Four concerns: Origin allowlist, per-IP rate limit,
// message/snapshot size bounds, and trustworthy client-IP extraction.

describe("parseAllowedOrigins()", () => {
  it("parses a single origin", () => {
    expect(parseAllowedOrigins("http://localhost:3000")).toEqual(["http://localhost:3000"]);
  });

  it("parses a CSV list of origins, trimming whitespace", () => {
    expect(parseAllowedOrigins("http://localhost:3000, https://board.example.com")).toEqual([
      "http://localhost:3000",
      "https://board.example.com",
    ]);
  });

  it("ignores empty segments and surrounding whitespace", () => {
    expect(parseAllowedOrigins(" http://localhost:3000 ,, ")).toEqual(["http://localhost:3000"]);
  });

  it("returns an empty list for undefined / empty input", () => {
    expect(parseAllowedOrigins(undefined)).toEqual([]);
    expect(parseAllowedOrigins("")).toEqual([]);
    expect(parseAllowedOrigins("   ")).toEqual([]);
  });
});

describe("isOriginAllowed()", () => {
  const allowed = ["http://localhost:3000", "https://board.example.com"];

  it("allows an origin that is in the allowlist (exact match)", () => {
    expect(isOriginAllowed("http://localhost:3000", allowed)).toBe(true);
    expect(isOriginAllowed("https://board.example.com", allowed)).toBe(true);
  });

  it("rejects an origin that is present but not in the allowlist (cross-site browser page)", () => {
    expect(isOriginAllowed("https://evil.example.com", allowed)).toBe(false);
  });

  it("rejects on a scheme mismatch (http vs https)", () => {
    expect(isOriginAllowed("https://localhost:3000", allowed)).toBe(false);
  });

  it("rejects on a port mismatch", () => {
    expect(isOriginAllowed("http://localhost:3001", allowed)).toBe(false);
  });

  it("allows an absent Origin header (non-browser tooling; documented policy, ADR-0017)", () => {
    // Browsers ALWAYS send Origin on a WS handshake and a cross-site page cannot suppress it, so a
    // missing Origin can only be non-browser tooling (e.g. server-to-server, raw `ws` probes). We
    // allow it; the threat model is the browser cross-site vector, which always carries Origin.
    expect(isOriginAllowed(undefined, allowed)).toBe(true);
  });

  it("rejects any present Origin when the allowlist is empty (fail-closed for browser requests)", () => {
    expect(isOriginAllowed("http://localhost:3000", [])).toBe(false);
    // ...but absent Origin is still allowed (non-browser tooling) even with an empty allowlist.
    expect(isOriginAllowed(undefined, [])).toBe(true);
  });
});

describe("clientIpFromRequest()", () => {
  // Build a minimal request-like object the helper reads: socket.remoteAddress + headers.
  function fakeReq(remoteAddress: string | undefined, xff?: string) {
    return {
      socket: { remoteAddress },
      headers: xff === undefined ? {} : { "x-forwarded-for": xff },
    };
  }

  it("uses socket.remoteAddress by default", () => {
    expect(clientIpFromRequest(fakeReq("1.2.3.4"), { trustProxy: false })).toBe("1.2.3.4");
  });

  it("IGNORES x-forwarded-for when trustProxy is off (anti-spoof default)", () => {
    // A client can set any XFF it likes; trusting it would let one IP forge many and defeat the limit.
    expect(clientIpFromRequest(fakeReq("1.2.3.4", "9.9.9.9"), { trustProxy: false })).toBe(
      "1.2.3.4",
    );
  });

  it("HONORS the RIGHTMOST x-forwarded-for entry when trustProxy is on (the IP the trusted proxy appended)", () => {
    // For a single trusted proxy, the proxy APPENDS the real peer as the last entry. The leftmost
    // entries are client-supplied and forgeable, so we take the rightmost (anti-spoof).
    expect(
      clientIpFromRequest(fakeReq("10.0.0.1", "9.9.9.9, 203.0.113.7"), { trustProxy: true }),
    ).toBe("203.0.113.7");
  });

  it("is NOT spoofable via a forged leading x-forwarded-for entry under trustProxy", () => {
    // A client prepends a fake IP; the trusted proxy appends the REAL one. Taking the rightmost ignores
    // the forged leading value, so one client can't mint many IPs to defeat the per-IP limit.
    expect(
      clientIpFromRequest(fakeReq("10.0.0.1", "1.1.1.1, 198.51.100.23"), { trustProxy: true }),
    ).toBe("198.51.100.23");
  });

  it("falls back to socket.remoteAddress under trustProxy when no XFF header is present", () => {
    expect(clientIpFromRequest(fakeReq("1.2.3.4"), { trustProxy: true })).toBe("1.2.3.4");
  });

  it("returns a stable sentinel when the remote address is unknown", () => {
    expect(clientIpFromRequest(fakeReq(undefined), { trustProxy: false })).toBe("unknown");
  });
});

describe("ConnectionRateLimiter (per-IP sliding window)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows up to the limit of connections from one IP within the window", () => {
    const limiter = new ConnectionRateLimiter({ limit: 3, windowMs: 1000 });
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
  });

  it("refuses the connection that exceeds the limit within the window", () => {
    const limiter = new ConnectionRateLimiter({ limit: 3, windowMs: 1000 });
    limiter.tryConnect("1.1.1.1");
    limiter.tryConnect("1.1.1.1");
    limiter.tryConnect("1.1.1.1");
    expect(limiter.tryConnect("1.1.1.1")).toBe(false);
  });

  it("lets a later connection through once the window has expired", () => {
    const limiter = new ConnectionRateLimiter({ limit: 2, windowMs: 1000 });
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
    expect(limiter.tryConnect("1.1.1.1")).toBe(false);

    // Slide past the window: the earliest two timestamps age out, so a new connection is admitted.
    vi.advanceTimersByTime(1001);
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
  });

  it("keeps distinct IPs on independent budgets", () => {
    const limiter = new ConnectionRateLimiter({ limit: 1, windowMs: 1000 });
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
    expect(limiter.tryConnect("1.1.1.1")).toBe(false);
    // A different IP is unaffected by the first IP exhausting its budget.
    expect(limiter.tryConnect("2.2.2.2")).toBe(true);
  });

  it("counts only the requests still inside the sliding window (partial expiry)", () => {
    const limiter = new ConnectionRateLimiter({ limit: 2, windowMs: 1000 });
    expect(limiter.tryConnect("1.1.1.1")).toBe(true); // t=0
    vi.advanceTimersByTime(600);
    expect(limiter.tryConnect("1.1.1.1")).toBe(true); // t=600
    expect(limiter.tryConnect("1.1.1.1")).toBe(false); // t=600, two in window

    // t=1001: the t=0 entry has aged out, the t=600 one is still in window -> one slot free.
    vi.advanceTimersByTime(401);
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
  });

  // Memory-bound (review finding): the limiter's per-IP Map must not grow without limit over the
  // long-lived sync process. tryConnect alone never deletes a bucket (an aged-out IP would leave a
  // permanent empty-array entry, keyed by attacker-controllable source IPs — a memory-DoS); sweep()
  // reclaims fully-aged-out buckets and is run on an interval by the entrypoint.
  it("sweep() drops every IP whose window has fully aged out", () => {
    const limiter = new ConnectionRateLimiter({ limit: 5, windowMs: 1000 });
    // A flood of distinct source IPs — exactly the unbounded-growth vector.
    for (let i = 0; i < 50; i++) limiter.tryConnect(`10.0.0.${i}`);
    expect(limiter.size()).toBe(50);

    // Before the window elapses, nothing is reclaimable yet (every bucket still has a live timestamp).
    expect(limiter.sweep()).toBe(0);
    expect(limiter.size()).toBe(50);

    // Once all timestamps have aged out, a sweep drops every bucket — the Map returns to empty.
    vi.advanceTimersByTime(1001);
    expect(limiter.sweep()).toBe(50);
    expect(limiter.size()).toBe(0);
  });

  it("sweep() keeps an IP that still has a live timestamp inside the window", () => {
    const limiter = new ConnectionRateLimiter({ limit: 5, windowMs: 1000 });
    limiter.tryConnect("1.1.1.1"); // t=0 — will age out
    vi.advanceTimersByTime(600);
    limiter.tryConnect("1.1.1.1"); // t=600 — still live after the sweep below
    limiter.tryConnect("2.2.2.2"); // t=600 — its only timestamp

    // t=1001: 1.1.1.1's t=0 aged out but its t=600 is live; 2.2.2.2's t=600 is live. Nothing dropped.
    vi.advanceTimersByTime(401);
    expect(limiter.sweep()).toBe(0);
    expect(limiter.size()).toBe(2);

    // t=1602: every timestamp (<= t=600) is now outside the window -> both buckets reclaimed.
    vi.advanceTimersByTime(601);
    expect(limiter.sweep()).toBe(2);
    expect(limiter.size()).toBe(0);
  });

  it("a swept-then-reconnecting IP gets a fresh full budget (sweep does not penalize)", () => {
    const limiter = new ConnectionRateLimiter({ limit: 1, windowMs: 1000 });
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
    expect(limiter.tryConnect("1.1.1.1")).toBe(false); // budget exhausted

    vi.advanceTimersByTime(1001);
    expect(limiter.sweep()).toBe(1); // its bucket is reclaimed

    // Reconnecting after the sweep behaves identically to a never-seen IP — a full budget, no penalty.
    expect(limiter.tryConnect("1.1.1.1")).toBe(true);
  });
});

describe("snapshot size bounds (NFR-4)", () => {
  it("exposes the max-frame constant as a single source of truth", () => {
    // A positive, generously-above-MVP-snapshot bound — asserted in one place (like SNAPSHOT_DEBOUNCE_MS).
    expect(typeof MAX_WS_MESSAGE_BYTES).toBe("number");
    expect(MAX_WS_MESSAGE_BYTES).toBeGreaterThan(0);
  });

  it("keeps the full-document snapshot bound DISTINCT from and far above the per-frame cap", () => {
    // ADR-0017 §3 / Phase-2 review: the per-frame cap (MAX_WS_MESSAGE_BYTES) and the full-document
    // save cap (MAX_SNAPSHOT_BYTES) guard DIFFERENT things. A snapshot is the WHOLE board serialized at
    // once and, with inline-base64 images (BoardCanvas), can legitimately run to several MiB — so its
    // bound must sit well above the per-frame cap, never be shared with it. Sharing the 8 MiB frame cap
    // is exactly what silently froze persistence for an image-heavy board.
    expect(typeof MAX_SNAPSHOT_BYTES).toBe("number");
    expect(MAX_SNAPSHOT_BYTES).toBeGreaterThan(MAX_WS_MESSAGE_BYTES);
    // Comfortably above a realistic multi-image inline-base64 board (tens of MiB).
    expect(MAX_SNAPSHOT_BYTES).toBeGreaterThanOrEqual(64 * 1024 * 1024);
  });

  it("measures the UTF-8 byte length of a snapshot's JSON", () => {
    expect(snapshotByteLength({ clock: 1, documents: [] })).toBe(
      Buffer.byteLength(JSON.stringify({ clock: 1, documents: [] }), "utf8"),
    );
  });

  it("accepts a snapshot at or under the configured max", () => {
    const small = { clock: 1, documents: [] };
    expect(snapshotWithinBounds(small, 1000)).toBe(true);
    // Exactly at the bound is accepted.
    const len = snapshotByteLength(small);
    expect(snapshotWithinBounds(small, len)).toBe(true);
  });

  it("rejects a snapshot whose JSON byte length exceeds the configured max", () => {
    const big = { clock: 1, documents: [{ blob: "x".repeat(5000) }] };
    expect(snapshotWithinBounds(big, 1000)).toBe(false);
  });

  it("defaults the bound to the full-document MAX_SNAPSHOT_BYTES (not the per-frame cap)", () => {
    const small = { clock: 1, documents: [] };
    expect(snapshotWithinBounds(small)).toBe(true);

    // A board that EXCEEDS the per-frame cap but is well under the snapshot cap — e.g. a couple of
    // pasted inline-base64 images (~12 MiB) — must still be accepted by the default save bound, or
    // persistence silently freezes and loses every later edit (the regression this split fixes).
    const inlineImageBoard = {
      clock: 1,
      documents: [{ blob: "x".repeat(12 * 1024 * 1024) }],
    };
    expect(snapshotByteLength(inlineImageBoard)).toBeGreaterThan(MAX_WS_MESSAGE_BYTES);
    expect(snapshotWithinBounds(inlineImageBoard)).toBe(true);
  });
});
