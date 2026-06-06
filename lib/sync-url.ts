import { z } from "zod";
import { boardIdSchema } from "@/lib/boards/schema";

// T2.4 — build the WebSocket connect URI the browser's `useSync` hook opens for a board. The sync
// server routes `/connect/:id` to one TLSocketRoom per board (server/rooms.ts `connectionPath`), so
// this is the single client-side place the path must agree with the server route. Pure logic — no
// React, no tldraw — so it is covered by the always-on `verify` lane.
//
// The base comes from NEXT_PUBLIC_SYNC_URL (the public ws(s):// origin of the sync process; see
// .env.example). It is EXTERNAL config, so we validate it with Zod (CONVENTIONS §2): a missing,
// empty, or non-ws(s) value is a misconfiguration we fail loudly on rather than silently opening a
// connection to the wrong place.

// The connect route segment — kept in lockstep with server/rooms.ts CONNECT_PREFIX (`/connect/`).
const CONNECT_SEGMENT = "connect";

/**
 * The sync server's public base URL. Must be a `ws://` (local dev) or `wss://` (production) origin —
 * tldraw's `useSync` speaks WebSocket, so an `http(s)://` typo is rejected here rather than failing
 * obscurely at connect time. Trailing slashes are tolerated by `buildSyncConnectUri`.
 */
export const syncBaseUrlSchema = z
  .string()
  .min(1, "NEXT_PUBLIC_SYNC_URL must be set")
  .regex(/^wss?:\/\/.+/, "NEXT_PUBLIC_SYNC_URL must be a ws:// or wss:// URL");

/**
 * Build the `<base>/connect/<boardId>` WebSocket URI `useSync` connects to.
 *
 * - `base` is validated against {@link syncBaseUrlSchema} (throws on missing / non-ws(s)); a single
 *   trailing slash is trimmed so the path is never doubled (`…5858//connect/…`).
 * - `boardId` is validated against the canonical `boardIdSchema` (same id format the server accepts),
 *   so a malformed id can't be smuggled into the connect path.
 */
export function buildSyncConnectUri(base: string | undefined, boardId: string): string {
  const validBase = syncBaseUrlSchema.parse(base);
  const validId = boardIdSchema.parse(boardId);
  const trimmed = validBase.replace(/\/+$/, "");
  return `${trimmed}/${CONNECT_SEGMENT}/${validId}`;
}
