import { describe, expect, it } from "vitest";
import { buildSyncConnectUri, syncBaseUrlSchema } from "@/lib/sync-url";

// T2.4 — the pure contract for turning NEXT_PUBLIC_SYNC_URL + a board id into the WebSocket connect
// URI that `useSync` opens (`<base>/connect/<boardId>`). The sync server routes `/connect/:id` to one
// TLSocketRoom per board (server/rooms.ts `connectionPath`), so this is the single place the client's
// path and the server's route must agree. Pure logic → covered by the always-on `verify` lane; the
// live ws round-trip is the Playwright persistence gate.

const BOARD_ID = "abcdefghijklmnopqrstu"; // a well-formed 21-char board id

describe("buildSyncConnectUri", () => {
  it("joins the base URL and board id into a /connect/:id WebSocket URI", () => {
    expect(buildSyncConnectUri("ws://localhost:5858", BOARD_ID)).toBe(
      `ws://localhost:5858/connect/${BOARD_ID}`,
    );
  });

  it("trims a single trailing slash on the base so the path is never doubled", () => {
    expect(buildSyncConnectUri("ws://localhost:5858/", BOARD_ID)).toBe(
      `ws://localhost:5858/connect/${BOARD_ID}`,
    );
  });

  it("supports a secure wss:// base (production)", () => {
    expect(buildSyncConnectUri("wss://sync.example.com", BOARD_ID)).toBe(
      `wss://sync.example.com/connect/${BOARD_ID}`,
    );
  });

  it("rejects a missing/empty base URL (misconfigured NEXT_PUBLIC_SYNC_URL)", () => {
    expect(() => buildSyncConnectUri(undefined, BOARD_ID)).toThrow();
    expect(() => buildSyncConnectUri("", BOARD_ID)).toThrow();
  });

  it("rejects a non-ws(s) base URL so a typo can't silently point at the wrong protocol", () => {
    expect(() => buildSyncConnectUri("http://localhost:5858", BOARD_ID)).toThrow();
  });
});

describe("syncBaseUrlSchema", () => {
  it("accepts a ws:// and wss:// base", () => {
    expect(syncBaseUrlSchema.safeParse("ws://localhost:5858").success).toBe(true);
    expect(syncBaseUrlSchema.safeParse("wss://sync.example.com").success).toBe(true);
  });

  it("rejects undefined, empty, and non-ws(s) values", () => {
    expect(syncBaseUrlSchema.safeParse(undefined).success).toBe(false);
    expect(syncBaseUrlSchema.safeParse("").success).toBe(false);
    expect(syncBaseUrlSchema.safeParse("http://localhost:5858").success).toBe(false);
  });
});
