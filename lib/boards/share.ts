import { z } from "zod";
import { boardIdSchema } from "@/lib/boards/schema";

// T5.4 — pure share-link builder (AC-6.2). The capability-URL share model: a board's unguessable id
// is the ONLY credential needed to join, so the share URL is simply <origin>/board/<id> — no token,
// no query param, nothing else. Pure + framework-agnostic (no DOM/clipboard here) so it lives in the
// fast `verify` lane; the browser surface (clipboard copy + announcement) is in <BoardHeader>.

// The origin must be a real http(s) URL. We parse it with the URL constructor and keep ONLY its
// `origin` (scheme + host + port), discarding any path/query/hash — a caller may pass
// `window.location.href` (which carries the current /board/... path), and we must never let that leak
// into the share link.
const httpOriginSchema = z
  .string()
  .url()
  .refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  }, "share origin must be an http(s) URL");

/**
 * Build a board's share URL from a base origin and board id (AC-6.2).
 *
 * @param origin any absolute http(s) URL — only its origin (scheme://host:port) is used.
 * @param boardId a well-formed board id (the unguessable capability).
 * @returns `<origin>/board/<id>`.
 * @throws if the origin is not a valid http(s) URL or the id is malformed.
 */
export function buildShareUrl(origin: string, boardId: string): string {
  const validOrigin = httpOriginSchema.parse(origin);
  const id = boardIdSchema.parse(boardId);
  // `new URL(origin).origin` normalises and drops any path/query/hash.
  return `${new URL(validOrigin).origin}/board/${id}`;
}
