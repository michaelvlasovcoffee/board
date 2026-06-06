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

// What the mocked useSync returns this render. Default is a healthy synced+online store; the
// reconnect-status cases (T3.2) override it to drive the offline / loading / error branches. Reset
// in beforeEach so cases don't bleed into one another.
type MockStore =
  | { status: "synced-remote"; connectionStatus: "online" | "offline"; store: typeof SYNC_STORE }
  | { status: "loading" }
  | { status: "error"; error: Error };
let mockStore: MockStore = {
  status: "synced-remote",
  connectionStatus: "online",
  store: SYNC_STORE,
};

vi.mock("tldraw/tldraw.css", () => ({}));

// A minimal fake editor for the in-canvas <PresenceList> child (T4.2): it reads self identity off
// editor.user and peers off getCollaborators(). No peers here — this test only asserts the roster is
// MOUNTED inside the canvas; the roster's own derivation is covered by tests/board/presence-list.test.tsx.
const FAKE_PRESENCE_EDITOR = {
  user: { getId: () => "user:self", getName: () => "Self", getColor: () => "#02B1CC" },
  getCollaborators: () => [] as Array<{ userId: string; userName: string; color: string }>,
};

vi.mock("tldraw", () => ({
  // A lightweight stand-in: records props and renders a marker so the test can assert mount count.
  // It mirrors the real <TldrawEditor> store-status handling that matters here: when handed an
  // `{ status: 'error' }` store it THROWS store.error during render (tldraw's TldrawEditor does
  // `case 'error': throw store.error`). This lets the tests prove BoardCanvas never hands an error
  // store to <Tldraw> (which, with no error boundary, would crash the whole board route). It also
  // RENDERS its children, since <PresenceList> (T4.2) is mounted as a child of <Tldraw> so it can read
  // the live editor — the test asserts that mount.
  Tldraw: (props: Record<string, unknown>) => {
    tldrawCalls.push(props);
    const store = props.store as { status?: string; error?: unknown } | undefined;
    if (store?.status === "error") throw store.error;
    return <div data-testid="tldraw-mock">{props.children as React.ReactNode}</div>;
  },
  setUserPreferences: (user: { id: string; name?: string | null; color?: string | null }) => {
    setUserPreferencesCalls.push(user);
  },
  // The component passes `assets` straight through to useSync; a harmless stand-in here.
  inlineBase64AssetStore: { upload: vi.fn(), resolve: vi.fn() },
  // <PresenceList> (rendered inside <Tldraw>) reads these: useEditor for the live editor, useValue to
  // derive the roster reactively. Reduced to their faithful minimum (return the fake editor; run the
  // compute fn now) so the roster mounts in this happy-dom test without a real tldraw editor.
  useEditor: () => FAKE_PRESENCE_EDITOR,
  useValue: (_name: string, fn: () => unknown, _deps: unknown[]) => fn(),
}));

vi.mock("@tldraw/sync", () => ({
  useSync: (opts: Record<string, unknown>) => {
    useSyncCalls.push(opts);
    return mockStore;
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
  // Default: a healthy synced+online store. Reconnect-status cases override per-test.
  mockStore = { status: "synced-remote", connectionStatus: "online", store: SYNC_STORE };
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

  // T4.2 — the presence roster (AC-4.2) is mounted INSIDE <Tldraw> so it can read the live editor
  // (useEditor only resolves under <Tldraw>). It must render with the canvas in the normal synced state.
  it("mounts the presence list inside the canvas (AC-4.2 roster)", () => {
    render(<BoardCanvas boardId={BOARD_ID} />);
    const presence = screen.getByTestId("presence-list");
    expect(presence).toBeInTheDocument();
    // Rendered as a CHILD of <Tldraw> (so useEditor resolves), not a detached sibling.
    expect(screen.getByTestId("tldraw-mock")).toContainElement(presence);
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

  // T3.2 — the "reconnecting" status (AC-3.4). The auto-reconnect + local-change buffering + resync
  // are provided by tldraw's TLSyncClient inside useSync (ADR-0013); the only NEW app code is this
  // badge, driven by the store's `connectionStatus` (on the synced-remote variant) and the initial
  // `status === 'loading'`. The wiring contract: show while offline/loading, hide when online/synced.

  it("does NOT show the reconnecting status while the store is synced AND online", () => {
    mockStore = { status: "synced-remote", connectionStatus: "online", store: SYNC_STORE };
    render(<BoardCanvas boardId={BOARD_ID} />);
    expect(screen.queryByTestId("reconnecting-status")).not.toBeInTheDocument();
    expect(screen.queryByText(/reconnecting/i)).not.toBeInTheDocument();
  });

  it("shows the reconnecting status when the (already-synced) store's connection drops to offline", () => {
    // A drop on an already-synced store keeps status === 'synced-remote' but flips connectionStatus to
    // 'offline' while tldraw auto-reconnects — the badge MUST key off connectionStatus, not just status.
    mockStore = { status: "synced-remote", connectionStatus: "offline", store: SYNC_STORE };
    render(<BoardCanvas boardId={BOARD_ID} />);
    expect(screen.getByTestId("reconnecting-status")).toBeInTheDocument();
  });

  it("shows the reconnecting status during the initial 'loading' connect AND keeps <Tldraw> mounted", () => {
    // While loading there is no store yet; the badge must still render. Crucially the canvas must stay
    // mounted across connect/drop so tldraw's TLSyncClient keeps buffering local changes (AC-3.3) — so
    // <Tldraw> is rendered in EVERY state, never conditionally swapped out.
    mockStore = { status: "loading" };
    render(<BoardCanvas boardId={BOARD_ID} />);
    expect(screen.getByTestId("reconnecting-status")).toBeInTheDocument();
    expect(screen.getByTestId("tldraw-mock")).toBeInTheDocument();
    expect(tldrawCalls).toHaveLength(1);
  });

  // T3.2 review fix — the `error` store status (AC-3.4 disconnection class). useSync produces
  // `{ status: 'error', error }` on any FATAL sync close (NOT_FOUND, FORBIDDEN, NOT_AUTHENTICATED,
  // RATE_LIMITED, …). The client is then disconnected, so AC-3.4 ("surface a visible status WHILE a
  // client is disconnected") applies. Critically, <Tldraw> THROWS store.error during render for an
  // error store, so BoardCanvas must NOT hand it through — it must render its own visible state.

  it("does NOT mount <Tldraw> with an error store (it would throw store.error and crash the route)", () => {
    mockStore = { status: "error", error: new Error("fatal sync close") };
    // If BoardCanvas (re)passes the error store to <Tldraw>, the mock rethrows store.error and this
    // render call throws — exactly the route crash the review flagged. It must not.
    expect(() => render(<BoardCanvas boardId={BOARD_ID} />)).not.toThrow();
  });

  it("surfaces a visible error status when the sync store is in the 'error' state (a disconnection class, AC-3.4)", () => {
    mockStore = { status: "error", error: new Error("fatal sync close") };
    render(<BoardCanvas boardId={BOARD_ID} />);
    expect(screen.getByTestId("sync-error-status")).toBeInTheDocument();
    // The error state is NOT a transient "reconnecting" — that badge must not be shown for it.
    expect(screen.queryByTestId("reconnecting-status")).not.toBeInTheDocument();
  });
});
