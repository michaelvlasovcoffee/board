import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { IDENTITY_COLORS, STORAGE_KEY } from "@/lib/identity";

// T4.1 — the REAL gate for live cursors (AC-4.1). WHEN a user moves their pointer over a board THE
// SYSTEM SHALL broadcast a live cursor (position + display name + color) to all OTHER users on that
// board. Like T3.1/T3.2 (ADR-0012/0013) this is a VERIFICATION-ONLY task: the broadcast-and-render is
// library-provided, not app code. The chain already exists end to end:
//   (1) <BoardCanvas> pushes THIS browser's LocalIdentity ({id,name,color}) into tldraw via
//       setUserPreferences (components/BoardCanvas.tsx) — the unit-level guarantee in
//       tests/board/board-canvas.test.tsx ("pushes this browser's local identity …");
//   (2) useSync derives presence from those user preferences (userId, userName, color, cursor{x,y})
//       and broadcasts an `instance_presence` record through the authoritative TLSocketRoom, which
//       relays presence to every session on the room;
//   (3) RoomRegistry.getOrCreateRoom returns the SAME room per board id, so two clients on one board
//       share presence;
//   (4) each peer's tldraw renders the others' presence as live cursors automatically.
// Presence is EPHEMERAL — never persisted (CONVENTIONS §7; server/persistence persists DOCUMENT
// changes only) — so there is no server change to make. The deliverable is this two-context proof.
//
// ASSERTION SEAM (verified live against the installed tldraw, per CLAUDE.md): we read peers back
// through the public editor API window.__boardEditor.getCollaboratorsOnCurrentPage(), which returns
// the OTHER users' InstancePresence records — each with `userId`, `userName`, `color` (#hex), and
// `cursor {x,y,type}` (node_modules/@tldraw/editor/.../CollaboratorsManager.mjs; record shape in
// @tldraw/tlschema/.../records/TLPresence.mjs). The collaborators query already excludes self
// (userId neq), so a collaborator is necessarily a PEER. We do NOT assert on tldraw-internal cursor
// DOM (.tl-cursor*/.tl-collaborator) — undocumented and version-specific; the editor API is the
// contract, the same window.__boardEditor seam every other spec uses. No pointer math beyond moving
// over the canvas; no wall-clock sleeps (expect.poll throughout, CONVENTIONS §5).
//
// TWO NON-OBVIOUS FACTS about tldraw's cursor broadcast, verified against the installed source and
// load-bearing for a NON-FLAKY gate (both would otherwise read a default cursor of {0,0} and let a
// broken broadcast pass):
//   • tldraw maintains its OWN broadcast pointer record (the source of `cursor`) ONLY while it has
//     collaborators — `InputsManager.updateFromEvent` writes the `pointer` record only when
//     `getCollaborators().length > 0`. So a mover must already SEE its peer before its pointer move
//     is recorded/broadcast. We therefore wait for the mover's `getCollaborators()` to be non-empty
//     BEFORE moving (waitForCollaborator), so the cursor reflects the real moved position, not {0,0}.
//   • the presence `userId` is the tldraw user id, which is PREFIXED `user:` over the raw identity id
//     (e.g. `user:<id>`). We match peers on that prefixed id (USER_ID_PREFIX) so the assertion pins
//     the exact seeded identity.
//
// PRECONDITION: DATABASE_URL must be set so the e2e sync server creates a SHARED room (docker compose
// up -d db first) — the same precondition as multiplayer.spec.ts / reconnect.spec.ts.
//
// SCOPE: AC-4.1 (cursors) ONLY. AC-4.2 (presence list join/leave = T4.2) and AC-4.3 (peer selection
// bounds = T4.3) are explicitly OUT OF SCOPE.

// A generous propagation budget for presence to settle over the WS under `next dev` + single-worker
// Playwright. We assert CORRECTNESS ("the peer sees a cursor with the right name/color/position"),
// NEVER the literal <200ms / 60Hz cursor-rate NFR-1 budget — that is deferred to Phase 6 T6.3
// (consistent with ADR-0012).
const PROPAGATION_TIMEOUT_MS = 10_000;

// tldraw brands the presence userId with this prefix over the raw identity id (TLUser id).
const USER_ID_PREFIX = "user:";

const createdIds = new Set<string>();

// A deterministic identity for a context, seeded into localStorage BEFORE navigation so the peer-side
// assertion can check the EXACT name + color (not a random Anon-xxxx + random palette color). `id` is
// a valid 21-char nanoid-shaped value and `color` is drawn from IDENTITY_COLORS, so identitySchema
// accepts it verbatim (an invalid id/color would be rejected and a fresh random identity generated).
type SeedIdentity = { id: string; name: string; color: string };

const ALICE: SeedIdentity = {
  id: "alice00000000000000aa",
  name: "Alice Cursor",
  color: IDENTITY_COLORS[0],
};
const BOB: SeedIdentity = {
  id: "bob000000000000000bbb",
  name: "Bob Cursor",
  color: IDENTITY_COLORS[8],
};

// The shape of one peer's presence as read back through the editor API. Mirrors the fields of
// InstancePresence we assert on; `cursor` is nullable until the peer's pointer has moved.
type PeerCursor = {
  userId: string;
  userName: string;
  color: string;
  cursor: { x: number; y: number } | null;
};

// The presence userId tldraw will report for a seeded identity (its TLUser id, `user:`-prefixed).
const presenceUserId = (identity: SeedIdentity): string => `${USER_ID_PREFIX}${identity.id}`;

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Open the board with a SEEDED identity. The init script runs BEFORE any page script on every
// navigation in this context, so localStorage holds the known identity before <BoardCanvas>'s mount
// effect reads it via getOrCreateIdentity — so the presence this context broadcasts carries the exact
// seeded name + color. We then wait for tldraw to mount AND the sync store to reach synced-remote (the
// editor is only published on window once <Tldraw store={syncStore}> mounts, which is gated on the ws
// handshake completing).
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

// Open a board in a brand-new browser context (its own ws connection, isolated storage), seeded with
// the given identity. Returns the context (for cleanup) and the synced page.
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

// Wait until `page`'s editor SEES at least one collaborator. tldraw only records/broadcasts this
// client's pointer while it has collaborators, so this must hold BEFORE we move the pointer (else the
// move is dropped and the broadcast cursor stays at its {0,0} default — a false green for a broken
// broadcast).
async function waitForCollaborator(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__boardEditor?.getCollaborators().length ?? 0), {
      timeout: PROPAGATION_TIMEOUT_MS,
    })
    .toBeGreaterThan(0);
}

// Move `page`'s pointer to two points INSIDE its .tl-canvas so tldraw records a real pointer position
// and useSync broadcasts a cursor with the moved x/y. Coordinates are derived from the live canvas
// bounding box so the move always lands on the surface regardless of viewport. `steps` makes tldraw
// observe intermediate moves (a single teleport can be coalesced).
async function movePointerOverCanvas(page: Page): Promise<void> {
  const box = await page.locator(".tl-canvas").boundingBox();
  if (!box) throw new Error("canvas has no bounding box");
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4, { steps: 5 });
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 5 });
}

// The EXACT page-space point tldraw wrote to THIS client's broadcast `pointer` record — the literal
// value useSync broadcasts and the peer's collaborator cursor must converge to. We compare the peer's
// received cursor against THIS (the mover's own broadcast value), not a captured screen point, because
// cursor x/y are page-space; reading it live (and polling) makes the cross-context comparison exact
// and race-free (a snapshot can be read mid-propagation, when the peer still holds an older value).
const broadcastCursor = (page: Page): Promise<{ x: number; y: number } | null> =>
  page.evaluate(() => {
    const editor = window.__boardEditor;
    if (!editor) return null;
    // The `pointer` record is a member of the TLRecord union; narrowing on its `typeName`
    // discriminant exposes its `x`/`y` (the page-space point useSync broadcasts) with no cast.
    const pointer = editor.store.allRecords().find((r) => r.typeName === "pointer");
    return pointer ? { x: pointer.x, y: pointer.y } : null;
  });

// Read THIS page's view of its peers (collaborators on the current page), projected to the fields
// AC-4.1 requires: userName + color + cursor position. The editor's collaborators query already
// excludes self, so every entry is a remote peer. NOTE: we use ...OnCurrentPage() because CURSORS are
// page-local (a peer only has a cursor on the page they're viewing); the single-page MVP board keeps
// both clients on the same page, so the `toHaveLength(1)` checks below hold. (The roster spec, which is
// page-AGNOSTIC, uses getCollaborators() instead.)
const peerCursors = (page: Page): Promise<PeerCursor[]> =>
  page.evaluate(() => {
    const editor = window.__boardEditor;
    if (!editor) return [];
    return editor.getCollaboratorsOnCurrentPage().map((c) => ({
      userId: c.userId,
      userName: c.userName,
      color: c.color,
      cursor: c.cursor ? { x: c.cursor.x, y: c.cursor.y } : null,
    }));
  });

// The single peer with `expectedUserId` whose cursor has a NON-default ({0,0}) position — or null if
// not yet present / still at the default. Used in expect.poll to wait for the peer's MOVED cursor,
// proving the pointer position propagated (not merely that a presence record exists).
async function movedPeer(page: Page, expectedUserId: string): Promise<PeerCursor | null> {
  const peers = await peerCursors(page);
  const peer = peers.find(
    (p) =>
      p.userId === expectedUserId && p.cursor !== null && (p.cursor.x !== 0 || p.cursor.y !== 0),
  );
  return peer ?? null;
}

// Assert that `peer`'s cursor (as seen by `viewerPage`) has CONVERGED to exactly the position
// `moverPage` is currently broadcasting. Both values are read live and the equality is polled, so it
// holds once propagation settles regardless of inter-message timing — an exact-position proof with no
// camera math and no flake. Returns once converged; throws on timeout (so a broken/scaled/stale
// broadcast fails the gate rather than passing on a coincidental near-match).
async function expectCursorConverges(
  viewerPage: Page,
  moverPage: Page,
  expectedUserId: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const broadcast = await broadcastCursor(moverPage);
        if (!broadcast || (broadcast.x === 0 && broadcast.y === 0)) return false;
        const peers = await peerCursors(viewerPage);
        const seen = peers.find((p) => p.userId === expectedUserId)?.cursor;
        return seen != null && seen.x === broadcast.x && seen.y === broadcast.y;
      },
      { timeout: PROPAGATION_TIMEOUT_MS },
    )
    .toBe(true);
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-4.1 — a pointer move broadcasts a live cursor (position + name + color) to the peer, both ways", async ({
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-cursor-${Date.now()}`);

  // Two independent clients on the SAME board, each with a deterministic, distinct identity.
  const alice = await openInContext(browser, baseURL ?? "/", id, ALICE);
  const bob = await openInContext(browser, baseURL ?? "/", id, BOB);

  try {
    // Alice must already SEE Bob before moving — tldraw only records/broadcasts her cursor while she
    // has a collaborator (see header note). Then Alice moves her pointer over her canvas.
    await waitForCollaborator(alice.page);
    await movePointerOverCanvas(alice.page);

    // Bob must see EXACTLY one collaborator — Alice — with her seeded name + color and a cursor whose
    // position has actually moved (not the {0,0} default), proving the cursor broadcast reached him.
    await expect
      .poll(() => movedPeer(bob.page, presenceUserId(ALICE)), { timeout: PROPAGATION_TIMEOUT_MS })
      .not.toBeNull();

    const bobView = await peerCursors(bob.page);
    expect(bobView).toHaveLength(1);

    const aliceAtBob = bobView[0];
    expect(aliceAtBob?.userId).toBe(presenceUserId(ALICE));
    // AC-4.1 requires NAME and COLOR (a position-only check would not satisfy "name + color").
    expect(aliceAtBob?.userName).toBe(ALICE.name);
    expect(aliceAtBob?.color).toBe(ALICE.color);

    // AC-4.1 requires POSITION: the cursor Bob holds for Alice CONVERGES to exactly the page-space
    // point Alice is broadcasting — an exact-position proof (polled so it's race-free), not just
    // "some non-zero value". This would fail for a broken, dropped, scaled, or stale broadcast.
    await expectCursorConverges(bob.page, alice.page, presenceUserId(ALICE));

    // Symmetric proof: Bob moves → Alice sees Bob's cursor with Bob's seeded name + color + position.
    await waitForCollaborator(bob.page);
    await movePointerOverCanvas(bob.page);

    await expect
      .poll(() => movedPeer(alice.page, presenceUserId(BOB)), { timeout: PROPAGATION_TIMEOUT_MS })
      .not.toBeNull();

    const aliceView = await peerCursors(alice.page);
    expect(aliceView).toHaveLength(1);
    const bobAtAlice = aliceView[0];
    expect(bobAtAlice?.userId).toBe(presenceUserId(BOB));
    expect(bobAtAlice?.userName).toBe(BOB.name);
    expect(bobAtAlice?.color).toBe(BOB.color);
    await expectCursorConverges(alice.page, bob.page, presenceUserId(BOB));
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});
