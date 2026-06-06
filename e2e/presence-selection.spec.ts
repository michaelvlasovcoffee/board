import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { TLShapeId } from "tldraw";
import { IDENTITY_COLORS, STORAGE_KEY } from "@/lib/identity";

// T4.3 — the gate for PEER SELECTION BOUNDS (AC-4.3, FR-4, PRD §4). The EARS verb is MAY: "WHEN a user
// has a selection THE SYSTEM MAY show that selection's bounds to peers" — explicitly a non-blocking
// nice-to-have. Like T4.1 cursors (ADR-0014) and T3.1/T3.2 (ADR-0012/0013), this is satisfiable with
// ZERO app/server code: the broadcast-and-render is entirely library-provided. The chain already exists:
//   (1) the local editor records THIS client's selection (selectedShapeIds + currentPageId) in its
//       `instance_presence` record (node_modules/@tldraw/tlschema/src/records/TLPresence.ts: a presence
//       record carries `selectedShapeIds: TLShapeId[]` and `currentPageId`);
//   (2) `useSync` broadcasts that presence record through the authoritative `TLSocketRoom`, which relays
//       it to every session on the room — the SAME presence broadcast path proven for cursors in T4.1;
//   (3) `RoomRegistry.getOrCreateRoom` returns the SAME room per board id, so two clients share presence;
//   (4) each peer's tldraw renders the others' selection bounds AUTOMATICALLY: the default
//       `CollaboratorShapeIndicatorOverlayUtil` (node_modules/tldraw/.../overlays/...) reads
//       `editor.getVisibleCollaboratorsOnCurrentPage().filter(p => p.selectedShapeIds.length > 0)` and
//       strokes each peer's selected-shape indicators in that peer's presence color. It is FIRST in
//       `defaultOverlayUtils` (node_modules/tldraw/dist-esm/lib/defaultOverlayUtils.mjs), and `<Tldraw>`
//       merges `defaultOverlayUtils` into `overlayUtils` by default (Tldraw.mjs:125-127
//       `mergeArraysAndReplaceDefaults("type", _overlayUtils, defaultOverlayUtils)`), so on the existing
//       `<Tldraw store={syncStore}>` in components/BoardCanvas.tsx the bounds render with no config.
// Presence is EPHEMERAL — never persisted (CONVENTIONS §7; server/persistence persists DOCUMENT changes
// only) — so there is no server change to make. The deliverable is this two-context proof.
//
// ASSERTION SEAM (verified live against the installed tldraw, per CLAUDE.md): we read peers back through
// the public editor API `window.__boardEditor.getCollaboratorsOnCurrentPage()`, which returns the OTHER
// users' `InstancePresence` records — each exposing `userId` (`user:`-prefixed), `color`, and
// `selectedShapeIds` (the exact field the overlay consumes; CollaboratorsManager.mjs returns full
// presence records). This is the same version-stable seam e2e/presence-cursors.spec.ts uses; we do NOT
// assert on the internal canvas overlay DOM (undocumented, version-specific). The collaborators query
// already excludes self (`userId neq self`), so every entry is necessarily a PEER.
//
// WHY getCollaboratorsOnCurrentPage() (page-filtered, no idle filter) and NOT the overlay's
// getVisibleCollaboratorsOnCurrentPage() (page-filtered + idle filter): the overlay drops a collaborator
// idle beyond collaboratorInactiveTimeoutMs, but we assert immediately after the selection action (the
// collaborator is freshly active) on the presence DATA the overlay consumes — so idle-timeout flake is
// avoided. Selection bounds only render/are reported for peers on the SAME tldraw page (currentPageId
// match); the default single-page board keeps both clients on one page, and we ensure the selected shape
// has propagated to the peer BEFORE asserting (the overlay further filters selectedShapeIds to shapes the
// viewer is currently rendering, so a peer can only show bounds for a shape it actually has).
//
// PRECONDITION: DATABASE_URL must be set so the e2e sync server creates a SHARED room (docker compose
// up -d db first) — the same precondition as multiplayer.spec.ts / presence-cursors.spec.ts.
//
// SCOPE: AC-4.3 (peer selection bounds) ONLY. The literal <200ms NFR-1 budget is NOT asserted (deferred
// to Phase 6 T6.3, consistent with ADR-0012/0014); we assert correctness within a generous propagation
// budget via expect.poll, never wall-clock sleeps.

// A generous propagation budget for presence to settle over the WS under `next dev` + single-worker
// Playwright. We assert CORRECTNESS ("the peer sees the selection with the right owner + color, and it
// clears on deselect"), NEVER the literal <200ms NFR-1 budget — that is deferred to Phase 6 T6.3.
const PROPAGATION_TIMEOUT_MS = 10_000;

// tldraw brands the presence userId with this prefix over the raw identity id (TLUser id).
const USER_ID_PREFIX = "user:";

const createdIds = new Set<string>();

// A deterministic identity for a context, seeded into localStorage BEFORE navigation so the peer-side
// assertion can check the EXACT color (not a random palette color). `id` is a valid 21-char nanoid-shaped
// value and `color` is drawn from IDENTITY_COLORS, so identitySchema accepts it verbatim (an invalid
// id/color would be rejected and a fresh random identity generated).
type SeedIdentity = { id: string; name: string; color: string };

const ALICE: SeedIdentity = {
  id: "alice00000000000000aa",
  name: "Alice Select",
  color: IDENTITY_COLORS[0],
};
const BOB: SeedIdentity = {
  id: "bob000000000000000bbb",
  name: "Bob Select",
  color: IDENTITY_COLORS[8],
};

// The presence userId tldraw will report for a seeded identity (its TLUser id, `user:`-prefixed).
const presenceUserId = (identity: SeedIdentity): string => `${USER_ID_PREFIX}${identity.id}`;

// One peer's selection as read back through the editor API — the fields AC-4.3's overlay consumes.
type PeerSelection = {
  userId: string;
  color: string;
  selectedShapeIds: string[];
};

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Open the board with a SEEDED identity. The init script runs BEFORE any page script on every navigation
// in this context, so localStorage holds the known identity before <BoardCanvas>'s mount effect reads it
// — so the presence this context broadcasts carries the exact seeded color. We then wait for tldraw to
// mount AND the sync store to reach synced-remote (the editor is only published on window once
// <Tldraw store={syncStore}> mounts, which is gated on the ws handshake completing).
async function openBoardAs(page: Page, id: string, identity: SeedIdentity): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      window.localStorage.setItem(key, value);
    },
    [STORAGE_KEY, JSON.stringify(identity)] as const,
  );
  await page.goto(`/board/${id}`);
  await expect(page.locator(".tl-canvas")).toBeVisible();
  await page.waitForFunction(() => window.__boardEditor !== undefined, undefined, {
    timeout: 15_000,
  });
}

// Open a board in a brand-new browser context (its own ws connection, isolated storage), seeded with the
// given identity. Returns the context (for cleanup) and the synced page.
async function openInContext(
  browser: Browser,
  baseURL: string,
  id: string,
  identity: SeedIdentity,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  await openBoardAs(page, id, identity);
  return { context, page };
}

// Retry a `page.evaluate`-backed action that can hit a transient "Execution context was destroyed"
// navigation. Under the full single-worker suite the shared `next dev` server can HMR-reload a page
// mid-evaluate, destroying the execution context (a harness/dev-server race, not a product bug — the
// isolated spec never sees it). Polled READS already self-retry inside expect.poll; this gives the
// one-shot ACTION evaluates the same resilience without wall-clock sleeps. Re-throws any other error
// immediately, and the final attempt's error, so a real failure still fails the gate.
async function withContextRetry<T>(action: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await action();
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes("Execution context was destroyed")) {
        throw err;
      }
      lastError = err;
    }
  }
  throw lastError;
}

// Sorted array of the page's shape ids (as strings). Used to wait for a created shape to propagate to the
// peer BEFORE we assert selection — a peer can only show bounds for a shape it actually renders.
const sortedShapeIds = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...(window.__boardEditor?.getCurrentPageShapeIds() ?? [])].map(String).sort(),
  );

// Create a geo (rectangle) shape and return the id tldraw ASSIGNED to it. We let tldraw mint the id
// (passing a branded id into the generic `createShape` triggers an excessively-deep type instantiation —
// see e2e/multiplayer.spec.ts). The returned id is what the test selects and asserts propagates.
async function createRectangle(page: Page): Promise<TLShapeId> {
  return withContextRetry(() =>
    page.evaluate(() => {
      const editor = window.__boardEditor;
      if (!editor) throw new Error("editor not ready");
      const before = new Set(editor.getCurrentPageShapeIds());
      editor.createShape({ type: "geo", x: 120, y: 120 });
      const created = [...editor.getCurrentPageShapeIds()].find((sid) => !before.has(sid));
      if (!created) throw new Error("createShape did not add a shape");
      return created;
    }),
  );
}

// Select exactly `shapeId` in `page`'s editor — the SELECT action whose bounds the overlay strokes for
// peers. The id crosses the page boundary as a plain string and is cast back to the branded id inside the
// browser (passing the branded `TLShapeId` straight into `select` triggers an excessively-deep type
// instantiation, mirroring the getShape note in e2e/multiplayer.spec.ts).
async function selectShape(page: Page, shapeId: TLShapeId): Promise<void> {
  await withContextRetry(() =>
    page.evaluate((sid) => {
      window.__boardEditor?.select(sid as unknown as TLShapeId);
    }, String(shapeId)),
  );
}

// Clear the selection in `page`'s editor — the DESELECT action that must clear the peer's bounds.
async function deselectAll(page: Page): Promise<void> {
  await withContextRetry(() => page.evaluate(() => window.__boardEditor?.selectNone()));
}

// Read `page`'s view of its peers' selections (collaborators on the CURRENT page, already self-excluded
// and page-filtered), projected to the fields the bounds overlay consumes: userId + color +
// selectedShapeIds. selectedShapeIds crosses the page boundary as plain strings.
const peerSelections = (page: Page): Promise<PeerSelection[]> =>
  page.evaluate(() => {
    const editor = window.__boardEditor;
    if (!editor) return [];
    return editor.getCollaboratorsOnCurrentPage().map((c) => ({
      userId: c.userId,
      color: c.color,
      selectedShapeIds: c.selectedShapeIds.map(String),
    }));
  });

// The single peer with `expectedUserId` (or null if not yet present). Used in expect.poll to wait for the
// peer's selection to converge to an expected set.
async function peerByUserId(page: Page, expectedUserId: string): Promise<PeerSelection | null> {
  const peers = await peerSelections(page);
  return peers.find((p) => p.userId === expectedUserId) ?? null;
}

// Prove that `selectorPage` selecting `shapeId` propagates to `viewerPage` as a peer presence whose
// selectedShapeIds CONTAINS that shape id AND whose owner + color match the selector's seeded identity —
// exactly the (owner, color, selected shapes) the CollaboratorShapeIndicatorOverlayUtil would stroke.
// First waits for the shape to render on the viewer (the overlay only bounds shapes the viewer holds),
// then polls the viewer's collaborator view. Race-free: both reads are polled, no wall-clock sleeps.
async function expectSelectionPropagates(
  viewerPage: Page,
  selectorPage: Page,
  selector: SeedIdentity,
  shapeId: TLShapeId,
): Promise<void> {
  // The shape must exist on the viewer first — a peer can only show bounds for a shape it renders, and
  // the overlay filters selectedShapeIds to rendering shapes.
  await expect
    .poll(() => sortedShapeIds(viewerPage), { timeout: PROPAGATION_TIMEOUT_MS })
    .toContain(String(shapeId));

  const expectedUserId = presenceUserId(selector);
  await selectShape(selectorPage, shapeId);

  // The viewer must see EXACTLY one peer presence whose selection contains the selected shape, owned by
  // the selector with the selector's seeded color — the data the bounds overlay strokes.
  await expect
    .poll(
      async () => {
        const peer = await peerByUserId(viewerPage, expectedUserId);
        return peer?.selectedShapeIds.includes(String(shapeId)) ?? false;
      },
      { timeout: PROPAGATION_TIMEOUT_MS },
    )
    .toBe(true);

  const peer = await peerByUserId(viewerPage, expectedUserId);
  expect(peer).not.toBeNull();
  expect(peer?.selectedShapeIds).toContain(String(shapeId));
  // The color is what the overlay strokes the bounds with — it must be the selector's seeded presence
  // color (so the peer can tell WHOSE selection it is).
  expect(peer?.color).toBe(selector.color);
}

// Prove that `selectorPage` clearing its selection propagates to `viewerPage` as that peer's
// selectedShapeIds going back to EMPTY — the bounds clear when the selection clears (not merely that a
// non-empty set once appeared, which a stuck-positive could fake).
async function expectSelectionClears(
  viewerPage: Page,
  selectorPage: Page,
  selector: SeedIdentity,
): Promise<void> {
  const expectedUserId = presenceUserId(selector);
  await deselectAll(selectorPage);
  await expect
    .poll(
      async () => (await peerByUserId(viewerPage, expectedUserId))?.selectedShapeIds.length ?? -1,
      { timeout: PROPAGATION_TIMEOUT_MS },
    )
    .toBe(0);
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-4.3 — a peer's selection (owner + color + selected shapes) propagates to peers, both ways, and clears on deselect", async ({
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-selection-${Date.now()}`);

  // Two independent clients on the SAME board, each with a deterministic, distinct identity.
  const alice = await openInContext(browser, baseURL ?? "/", id, ALICE);
  const bob = await openInContext(browser, baseURL ?? "/", id, BOB);

  try {
    // Alice creates a shape; it must propagate so Bob renders it, THEN Alice selects it — Bob must see
    // Alice's presence carry that shape in selectedShapeIds, in Alice's seeded color (the bounds the
    // overlay strokes for Bob).
    const aliceShape = await createRectangle(alice.page);
    await expectSelectionPropagates(bob.page, alice.page, ALICE, aliceShape);

    // DESELECT proof: Alice clears her selection → Bob's view of Alice's selectedShapeIds goes back to
    // empty (the bounds clear), proving the bounds track the live selection, not a one-shot non-empty set.
    await expectSelectionClears(bob.page, alice.page, ALICE);

    // Symmetric proof Bob → Alice: Bob creates + selects a distinct shape; Alice must see Bob's selection
    // in Bob's color, then see it clear on Bob's deselect.
    const bobShape = await createRectangle(bob.page);
    await expectSelectionPropagates(alice.page, bob.page, BOB, bobShape);
    await expectSelectionClears(alice.page, bob.page, BOB);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});
