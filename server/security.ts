// T5.1 — the pure, unit-testable security gates for the sync-server WS handshake (NFR-4).
//
// WebSockets bypass the same-origin policy, so the live `useSync` connections shipped in T2.4 are
// otherwise cross-site-connectable: any page on the web can open a `useSync` socket to a victim's
// board. This module provides the DB-/ws-free predicates the upgrade handler wires together —
// Origin allowlist, per-IP connection rate limit, trustworthy client-IP extraction, and snapshot/
// message size bounds — so the LOGIC is covered by the `npm run verify` lane and the live handshake
// is proven by Playwright (e2e/sync-security.spec.ts). The decisions (no-Origin policy, rate-limit
// window, trusted-proxy stance, size bounds) are recorded in docs/decisions/ADR-0017.
//
// SERVER-ONLY: the web app must never import this module (CONVENTIONS §4/§7).

// ── Origin allowlist ──────────────────────────────────────────────────────────────────────────

/**
 * Parse the `ALLOWED_ORIGINS` env (a CSV of allowed web-app origins) into a trimmed list, dropping
 * empty segments. `undefined`/empty yields `[]`. Centralised so the policy is parsed in one place.
 */
export function parseAllowedOrigins(csv: string | undefined): string[] {
  if (!csv) return [];
  return csv
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);
}

/**
 * Decide whether a WS `/connect` handshake's `Origin` header is permitted.
 *
 * Policy (ADR-0017): a PRESENT Origin must exactly match an entry in the allowlist — browsers always
 * send Origin on a WS handshake and a cross-site page cannot forge or suppress it, so a present-but-
 * disallowed Origin is the browser cross-site vector and is rejected (fail-closed, including when the
 * allowlist is empty). An ABSENT Origin can only be non-browser tooling (server-to-server, raw `ws`
 * probes), which is outside the cross-site threat model, so it is allowed. The residual (a non-browser
 * client suppressing Origin to bypass the allowlist) is documented in ADR-0017.
 */
export function isOriginAllowed(origin: string | undefined, allowed: string[]): boolean {
  if (origin === undefined) return true; // non-browser tooling; see policy above.
  return allowed.includes(origin);
}

// ── Client-IP extraction (for the per-IP rate limiter) ──────────────────────────────────────────

/** The minimal request shape the IP extractor reads. */
export interface IpRequest {
  socket: { remoteAddress?: string | undefined };
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Resolve the client IP for rate limiting. Defaults to `socket.remoteAddress` (the real peer). The
 * `x-forwarded-for` header is honored ONLY when `trustProxy` is enabled (a production deploy behind a
 * TLS-terminating proxy — ARCHITECTURE §7): otherwise any client could forge XFF and defeat the
 * per-IP limit (ADR-0017, off by default). Returns a stable `"unknown"` sentinel when the address is
 * unavailable so such requests still share one bucket rather than each looking like a new IP.
 *
 * XFF anti-spoof (review): each proxy APPENDS the address it received from, so for a SINGLE trusted
 * proxy the value it added — the real client IP — is the RIGHTMOST entry; the leftmost entries are
 * whatever the client itself sent and are forgeable. We therefore take the LAST entry, never the
 * first. `SYNC_TRUST_PROXY` must only be enabled behind exactly one trusted hop that appends XFF
 * (ADR-0017); with >1 hop, take the (n+1)-th from the end for n trusted hops.
 */
export function clientIpFromRequest(req: IpRequest, opts: { trustProxy: boolean }): string {
  if (opts.trustProxy) {
    const header = req.headers["x-forwarded-for"];
    const raw = Array.isArray(header) ? header[header.length - 1] : header;
    const parts = raw?.split(",").map((p) => p.trim()) ?? [];
    const last = parts.at(-1);
    if (last) return last;
  }
  return req.socket.remoteAddress ?? "unknown";
}

// ── Per-IP connection rate limiter (sliding window) ─────────────────────────────────────────────

/**
 * A pure sliding-window rate limiter keyed by client IP. `tryConnect(ip)` records the attempt and
 * returns whether it is within budget: at most `limit` connections per `windowMs` per IP. Distinct
 * IPs have independent budgets. Time is read via `Date.now()` so unit tests drive it with fake timers
 * (no wall-clock sleeps, CONVENTIONS §5).
 *
 * Memory is bounded by `sweep()`: `tryConnect` alone never deletes a bucket (an aged-out IP would
 * otherwise leave a permanent empty-array entry, so a flood of distinct source IPs grows the Map
 * without limit — a memory-DoS on the long-lived sync process). The owner runs `sweep()` on a low-
 * frequency interval (every window) to drop every fully-aged-out IP. The entrypoint wires this up; in
 * tests `sweep()`/`size()` make the bound assertable.
 */
export class ConnectionRateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  // IP -> the connection timestamps still inside the current window (ascending order).
  private readonly hits = new Map<string, number[]>();

  constructor(opts: { limit: number; windowMs: number }) {
    this.limit = opts.limit;
    this.windowMs = opts.windowMs;
  }

  /**
   * Record a connection attempt from `ip` and return `true` when it is within budget, `false` when it
   * exceeds the per-IP limit for the current window. A refused attempt is NOT counted toward the
   * window, so a flood does not extend the penalty (it just keeps being refused until older hits age
   * out).
   */
  tryConnect(ip: string): boolean {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(ip) ?? []).filter((t) => t > cutoff);

    if (recent.length >= this.limit) {
      // Over budget: refuse WITHOUT recording the attempt. Persist the pruned window so the refusal
      // is consistent until older hits age out. (recent is non-empty here — it's at/over the limit —
      // so this never leaves an empty bucket; the delete branch below handles emptiness.)
      this.hits.set(ip, recent);
      return false;
    }

    recent.push(now);
    this.hits.set(ip, recent);
    return true;
  }

  /**
   * Drop every IP whose window has fully aged out, so the `hits` Map cannot grow unbounded across the
   * long-lived sync process's lifetime (a NFR-4 hardening gate must not itself become a memory-DoS
   * vector keyed by attacker-controllable source IPs). Cheap and idempotent; the entrypoint runs it on
   * a low-frequency interval (every window). Returns the number of buckets dropped (for logging/tests).
   */
  sweep(): number {
    const cutoff = Date.now() - this.windowMs;
    let dropped = 0;
    for (const [ip, hits] of this.hits) {
      // An entry is dead once none of its timestamps remain inside the window.
      if (hits.every((t) => t <= cutoff)) {
        this.hits.delete(ip);
        dropped++;
      }
    }
    return dropped;
  }

  /** Current number of tracked IP buckets — for the memory-bound assertion in tests/observability. */
  size(): number {
    return this.hits.size;
  }
}

// ── Message / snapshot size bounds ──────────────────────────────────────────────────────────────

// TWO DISTINCT bounds (NFR-4 "bounds message/snapshot size"), kept separate ON PURPOSE — see ADR-0017
// §3. They guard different things and a single shared value mis-sizes one of them:
//
//   - MAX_WS_MESSAGE_BYTES — the inbound per-FRAME cap. tldraw chunks client→server messages at ~1 MiB
//     (@tldraw/sync-core MAX_CLIENT_SENT_MESSAGE_SIZE_BYTES), so a single live frame is small; this is
//     the hostile-frame ceiling. Wired to the `ws` `maxPayload` option, which auto-closes (1009) an
//     over-cap frame without crashing the process.
//   - MAX_SNAPSHOT_BYTES — the FULL-DOCUMENT save cap. A snapshot is the WHOLE board serialized at once,
//     not a single frame: with tldraw's inline-base64 asset store (BoardCanvas) every pasted image is
//     embedded in the document, so a legitimate board with a few images can easily total several MiB.
//     This bound must therefore sit WELL ABOVE realistic inline-asset totals — sharing the 8 MiB frame
//     cap would silently freeze persistence the moment a board crossed it (the save throws, the
//     persister swallows it, and every later edit — including the images that pushed it over — is lost
//     on eviction). It is a backstop against a pathological/hostile snapshot, not a per-image limit.
//
// Each is asserted in exactly one place (like SNAPSHOT_DEBOUNCE_MS in persistence.ts).
export const MAX_WS_MESSAGE_BYTES = 8 * 1024 * 1024; // 8 MiB — inbound per-frame cap
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024; // 256 MiB — full-document save cap (inline assets)

/** The UTF-8 byte length of a snapshot's JSON serialization (what the WS frame / DB row carries). */
export function snapshotByteLength(snapshot: unknown): number {
  return Buffer.byteLength(JSON.stringify(snapshot), "utf8");
}

/**
 * Whether a snapshot is within the configured byte bound. Used to refuse a pathological/hostile
 * oversized payload before loading it into a room or saving it to Postgres, rather than processing it
 * (NFR-4). Defaults to `MAX_SNAPSHOT_BYTES` — the FULL-DOCUMENT cap, NOT the per-frame
 * `MAX_WS_MESSAGE_BYTES` — because an inline-base64 board is the whole document at once and can run to
 * several MiB legitimately (see the bounds note above). A snapshot exactly at the bound is accepted.
 */
export function snapshotWithinBounds(snapshot: unknown, maxBytes = MAX_SNAPSHOT_BYTES): boolean {
  return snapshotByteLength(snapshot) <= maxBytes;
}
