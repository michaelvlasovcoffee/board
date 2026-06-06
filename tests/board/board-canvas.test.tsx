import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDENTITY_COLORS, type LocalIdentity, STORAGE_KEY } from "@/lib/identity";
import { buildSyncConnectUri } from "@/lib/sync-url";

// T2.4 — wiring contract for <BoardCanvas> once it is backed by the SYNC store (AC-5.3/5.4 seam).
// tldraw renders a real WebGL/DOM canvas that CANNOT mount in happy-dom, and `useSync` opens a live
// WebSocket — neither is exercisable here — so the persist→reload/restart behaviour is proven by
// Playwright (e2e/board-persistence.spec.ts). Here we mock `tldraw` AND `@tldraw/sync` and assert
// ONLY the wiring this component owns:
//   • <Tldraw> is rendered exactly once,
//   • `useSync` is called with the WebSocket connect URI for this board (sync server, not local
//     IndexedDB — so the sync server stays the only writer of canvas state, CONVENTIONS §7),
//   • the synced `store` returned by `useSync` is handed to <Tldraw> (no `persistenceKey`),
//   • `onMount` still publishes the editor on window.__boardEditor (the e2e driver seam),
//   • this browser's LocalIdentity (id/name/color) is pushed to tldraw via setUserPreferences
//     (AC-6.1 seam).
// Mocking also stubs the `tldraw/tldraw.css` import (happy-dom has no CSS loader).

// Capture every prop tldraw's <Tldraw> is called with, every setUserPreferences payload, and the
// options `useSync` was called with.
const tldrawCalls: Array<Record<string, unknown>> = [];
const setUserPreferencesCalls: Array<{ id: string; name?: string | null; color?: string | null }> =
  [];
const useSyncCalls: Array<Record<string, unknown>> = [];

// A sentinel store object: useSync returns it (status synced-remote); the component must pass exactly
// this through to <Tldraw store={…}> so the canvas reads/writes the synced store, never a local one.
const SYNC_STORE = { __sentinel: "sync-store" } as const;

vi.mock("tldraw/tldraw.css", () => ({}));

vi.mock("tldraw", () => ({
  // A lightweight stand-in: records props and renders a marker so the test can assert mount count.
  Tldraw: (props: Record<string, unknown>) => {
    tldrawCalls.push(props);
    return <div data-testid="tldraw-mock" />;
  },
  setUserPreferences: (user: { id: string; name?: string | null; color?: string | null }) => {
    setUserPreferencesCalls.push(user);
  },
  // The component passes `assets` straight through to useSync; a harmless stand-in here.
  inlineBase64AssetStore: { upload: vi.fn(), resolve: vi.fn() },
}));

vi.mock("@tldraw/sync", () => ({
  useSync: (opts: Record<string, unknown>) => {
    useSyncCalls.push(opts);
    return { status: "synced-remote", connectionStatus: "online", store: SYNC_STORE };
  },
}));

// Import AFTER the mocks are registered so BoardCanvas binds to the mocked modules.
const { BoardCanvas } = await import("@/components/BoardCanvas");

const BOARD_ID = "abcdefghijklmnopqrstu"; // a well-formed 21-char board id
const SYNC_BASE = "ws://localhost:5858";

const IDENTITY: LocalIdentity = {
  id: "id000000000000000000x",
  name: "Ada",
  color: IDENTITY_COLORS[3],
};

beforeEach(() => {
  tldrawCalls.length = 0;
  setUserPreferencesCalls.length = 0;
  useSyncCalls.length = 0;
  // The component reads NEXT_PUBLIC_SYNC_URL to build the connect URI.
  vi.stubEnv("NEXT_PUBLIC_SYNC_URL", SYNC_BASE);
  window.localStorage.clear();
  // Seed a known identity so the component reads a deterministic value, not a random fresh one.
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(IDENTITY));
});

afterEach(() => {
  vi.unstubAllEnvs();
  window.localStorage.clear();
});

describe("BoardCanvas", () => {
  it("renders <Tldraw> exactly once", () => {
    render(<BoardCanvas boardId={BOARD_ID} />);
    expect(screen.getByTestId("tldraw-mock")).toBeInTheDocument();
    expect(tldrawCalls).toHaveLength(1);
  });

  it("connects useSync to the sync server via the board's /connect/:id WebSocket URI", () => {
    render(<BoardCanvas boardId={BOARD_ID} />);
    expect(useSyncCalls).toHaveLength(1);
    expect(useSyncCalls[0]?.uri).toBe(buildSyncConnectUri(SYNC_BASE, BOARD_ID));
  });

  it("hands the synced store to <Tldraw> and sets NO local persistenceKey (sync is the writer)", () => {
    render(<BoardCanvas boardId={BOARD_ID} />);
    // <Tldraw store={…}> accepts the whole RemoteTLStoreWithStatus (it renders its own loading/error
    // UI internally); what matters is the canvas reads the SYNCED store, never a local one.
    const store = tldrawCalls[0]?.store as { status?: string; store?: unknown } | undefined;
    expect(store?.status).toBe("synced-remote");
    expect(store?.store).toBe(SYNC_STORE);
    expect(tldrawCalls[0]?.persistenceKey).toBeUndefined();
  });

  it("publishes the editor on window.__boardEditor via onMount (e2e driver seam)", () => {
    render(<BoardCanvas boardId={BOARD_ID} />);
    expect(typeof tldrawCalls[0]?.onMount).toBe("function");
  });

  it("pushes this browser's local identity (id/name/color) into tldraw user preferences", () => {
    render(<BoardCanvas boardId={BOARD_ID} />);
    expect(setUserPreferencesCalls).toContainEqual(
      expect.objectContaining({
        id: IDENTITY.id,
        name: IDENTITY.name,
        color: IDENTITY.color,
      }),
    );
  });
});
