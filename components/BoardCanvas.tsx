"use client";

import { useSync } from "@tldraw/sync";
import { useEffect, useMemo } from "react";
import {
  type Editor,
  inlineBase64AssetStore,
  setUserPreferences,
  type TLStoreWithStatus,
  Tldraw,
} from "tldraw";
import "tldraw/tldraw.css";
import { PresenceList } from "@/components/PresenceList";
import { getOrCreateIdentity } from "@/lib/identity";
import { buildSyncConnectUri } from "@/lib/sync-url";

// Expose the live tldraw Editor on the window so the Playwright gates (e2e/board-canvas.spec.ts,
// e2e/board-persistence.spec.ts) can drive create/move/resize/delete + undo/redo deterministically
// via the public editor API, instead of brittle pointer-coordinate drawing whose DOM selectors shift
// between tldraw versions. Typed (no `any`, CONVENTIONS §2); harmless in production — it only holds a
// reference the app already owns.
declare global {
  interface Window {
    __boardEditor?: Editor;
  }
}

// T2.4 — the canvas client component, now wired END-TO-END to the sync server (AC-5.3/5.4).
//
// SCOPE CHANGE FROM T2.1 (ADR-0011, supersedes ADR-0009 §1): the canvas no longer uses tldraw's local
// `persistenceKey` (per-browser IndexedDB). It uses the **`useSync` store** — the WebSocket store
// backed by the persistent sync server — so every edit flows client → sync server → Postgres, and the
// sync server stays the ONLY writer of canvas state (CONVENTIONS §7, ARCHITECTURE §1/§5). On open the
// room cold-loads the board's last snapshot from Postgres, so reload (AC-5.3) and restart/eviction
// (AC-5.4) both restore the last persisted state.
//
// `useSync({ uri })` returns a RemoteTLStoreWithStatus that progresses loading → synced-remote (or
// error). We hand its `.store` to <Tldraw store={…}> once synced; while connecting we render a minimal
// status surface. `assets` is required by useSync; we use tldraw's inline base64 asset store — fine
// for the MVP (no external blob storage; deferred in PRD §7). The connect URI is built from
// NEXT_PUBLIC_SYNC_URL + the board id (lib/sync-url.ts), the single place the client path agrees with
// the server's `/connect/:id` route.
//
// IDENTITY (AC-6.1 seam): this browser's LocalIdentity ({id,name,color}) — a verified subset of
// tldraw's TLUserPreferences (lib/identity.ts) — is pushed via setUserPreferences so cursors/presence
// will carry a stable name + color (the cross-context proof is Phase 4). We do this in a post-mount
// effect, never during render: identity is read from localStorage, unavailable during SSR, so reading
// it at render time would risk a hydration mismatch. useSync's default user store is backed by these
// same localStorage user preferences, so the identity is also what gets broadcast.
//
// RECONNECT + STATUS (T3.2, AC-3.3/3.4): auto-reconnect, buffering of un-acknowledged local changes,
// and resync-on-reconnect are ALL provided by tldraw's TLSyncClient inside `useSync` — there is no app
// code to write for that (ADR-0013). The web app's ONLY job is to SURFACE a "reconnecting" status
// (AC-3.4): we show the badge while the store is connecting (`status === 'loading'`) or its live
// connection has dropped (`status === 'synced-remote' && connectionStatus === 'offline'`, what a
// mid-session WS drop looks like while tldraw auto-reconnects), and clear it once the socket is back
// (`synced-remote` + `connectionStatus: 'online'`). NOTE: `connectionStatus` reflects the WS connection
// (it flips to 'online' on socket reconnect), which is the closest signal the store exposes — tldraw
// then completes its document re-handshake/replay; there is no separate "document fully resynced" flag
// in the store union, so the badge clears on reconnect, marginally before resync completes. The badge is an OVERLAY over a continuously-mounted <Tldraw>,
// never a conditional that unmounts it: unmounting <Tldraw> would destroy the in-memory TLSyncClient
// and its un-acked-change buffer, breaking AC-3.3. So the canvas stays mounted in every recoverable state.
//
// FATAL SYNC ERROR (`status === 'error'`): useSync emits `{ status: 'error', error }` on any
// NON-recoverable close — NOT_FOUND, FORBIDDEN, NOT_AUTHENTICATED, RATE_LIMITED, or any other fatal
// sync error (@tldraw/sync useSync). This is its OWN disconnection class: the client is disconnected
// and will NOT auto-reconnect, so AC-3.4's "surface a visible status while disconnected" still applies —
// but it is terminal, not a transient "reconnecting" blip, so it gets a distinct, non-transient error
// banner. Crucially we must NOT hand an error store to <Tldraw>: TldrawEditor does
// `case 'error': throw store.error` DURING RENDER, and with no error boundary on this route that throw
// crashes the whole board page. So for the error state we render the banner INSTEAD of <Tldraw>. As
// defense-in-depth, app/board/[id]/error.tsx is a route error boundary so any unexpected render throw
// degrades to a recoverable error view rather than a blank/dev-overlay crash.

export type BoardCanvasProps = {
  /** The board id; also the sync room id (its `/connect/:id` route on the sync server). */
  boardId: string;
};

// Whether to surface the transient "reconnecting" badge for the current sync-store state (AC-3.4).
// True while the store is doing its initial connect (`loading`) or a live connection has dropped
// (`synced-remote` + `connectionStatus: 'offline'`); false once synced AND online. The terminal
// `error` state is NOT a transient reconnect — it's handled upstream with its own banner before this
// runs, so it correctly falls through to `false` here. Narrowing on the discriminated union keeps this
// type-safe with no `any` — `connectionStatus` only exists on the `synced-remote` variant.
function isReconnecting(store: TLStoreWithStatus): boolean {
  if (store.status === "loading") return true;
  if (store.status === "synced-remote") return store.connectionStatus === "offline";
  return false;
}

export function BoardCanvas({ boardId }: BoardCanvasProps): React.ReactElement {
  // Resolve and apply identity on the client only (localStorage is browser-only) and post-mount, so
  // reading it never causes a hydration mismatch. Kept out of render state so the store/canvas mount
  // exactly once — re-instantiating on every render would be wasteful and churn the connection.
  useEffect(() => {
    const identity = getOrCreateIdentity();
    // LocalIdentity is a structural subset of TLUserPreferences (id required; name/color optional),
    // so it maps on with no reshaping (lib/identity.ts INTEGRATION SEAM).
    setUserPreferences({ id: identity.id, name: identity.name, color: identity.color });
  }, []);

  // Build the WebSocket connect URI once per board. Memoised so `useSync` sees a stable string and
  // doesn't tear down/reopen the connection on every render. `buildSyncConnectUri` validates
  // NEXT_PUBLIC_SYNC_URL (Zod) and the id, so a misconfiguration fails loudly here, not at connect.
  const uri = useMemo(
    () => buildSyncConnectUri(process.env.NEXT_PUBLIC_SYNC_URL, boardId),
    [boardId],
  );

  // The synced store: a WebSocket store backed by the sync server (the only canvas-state writer). The
  // room cold-loads the board's last Postgres snapshot, so this is how reload/restart restore state.
  const store: TLStoreWithStatus = useSync({ uri, assets: inlineBase64AssetStore });

  // FATAL sync error (terminal disconnection): render a visible error banner INSTEAD of <Tldraw>.
  // Passing an error store to <Tldraw> makes TldrawEditor throw store.error during render, which —
  // with no error boundary — would crash the route. This satisfies AC-3.4 for the non-recoverable
  // disconnection class (the client is disconnected; surface a visible status) without that crash.
  if (store.status === "error") {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 p-8 text-center">
        <div
          data-testid="sync-error-status"
          role="alert"
          className="max-w-md rounded-lg border border-red-500/30 bg-red-500/10 px-6 py-5"
        >
          <p className="font-semibold text-lg">Lost connection to this board</p>
          <p className="mt-1 text-foreground/70 text-sm">
            We couldn't sync your changes with the server. Reload the page to try again.
          </p>
        </div>
      </div>
    );
  }

  // tldraw measures its parent and its own `.tl-container` fills it. A percentage height (`h-full`)
  // would resolve to 0 here because the flex cell's height is flex-derived, not an explicitly set
  // length — so we pin the wrapper to fill its `relative` parent with `absolute inset-0`, giving
  // tldraw a concrete box to render into (the board page provides the positioned full-viewport cell).
  //
  // <Tldraw> is rendered for every RECOVERABLE store state here (loading/synced), so the TLSyncClient —
  // and its buffer of un-acked local changes — survives a connection drop (AC-3.3). The reconnecting
  // badge is a sibling OVERLAY, shown only while reconnecting/connecting (AC-3.4).
  const reconnecting = isReconnecting(store);
  return (
    <div className="absolute inset-0">
      <Tldraw
        store={store}
        onMount={(editor) => {
          window.__boardEditor = editor;
        }}
      >
        {/* T4.2 — the active-collaborators roster (AC-4.2). Rendered as a CHILD of <Tldraw> so it sits
            inside the editor context and reads live presence via useEditor()/useValue(); tldraw renders
            children alongside (not instead of) its default canvas + UI. It updates on peer join/leave. */}
        <PresenceList />
      </Tldraw>
      {/* An ALWAYS-MOUNTED polite live region so assistive tech announces connect/disconnect
          transitions (NFR-7): a live region that is inserted/removed wholesale is often NOT announced,
          whereas one that stays in the DOM and only changes its TEXT is. */}
      <output aria-live="polite" className="sr-only">
        {reconnecting ? "Reconnecting to the board…" : ""}
      </output>
      {/* The VISIBLE badge (AC-3.4). Conditionally rendered so the visible/hidden e2e assertions stay
          clean; the screen-reader announcement is handled by the live region above. */}
      {reconnecting ? (
        <div
          data-testid="reconnecting-status"
          className="absolute top-2 left-1/2 z-50 -translate-x-1/2 rounded-full bg-amber-500 px-3 py-1 text-sm font-medium text-white shadow"
        >
          Reconnecting…
        </div>
      ) : null}
    </div>
  );
}
