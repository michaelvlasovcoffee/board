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

export type BoardCanvasProps = {
  /** The board id; also the sync room id (its `/connect/:id` route on the sync server). */
  boardId: string;
};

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

  // tldraw measures its parent and its own `.tl-container` fills it. A percentage height (`h-full`)
  // would resolve to 0 here because the flex cell's height is flex-derived, not an explicitly set
  // length — so we pin the wrapper to fill its `relative` parent with `absolute inset-0`, giving
  // tldraw a concrete box to render into (the board page provides the positioned full-viewport cell).
  return (
    <div className="absolute inset-0">
      <Tldraw
        store={store}
        onMount={(editor) => {
          window.__boardEditor = editor;
        }}
      />
    </div>
  );
}
