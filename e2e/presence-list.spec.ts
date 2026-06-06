import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { IDENTITY_COLORS, STORAGE_KEY } from "@/lib/identity";

// T4.2 — the REAL gate for the presence ROSTER (AC-4.2). WHEN a user JOINS or LEAVES a board THE SYSTEM
// SHALL update the presence list of active collaborators for everyone on the board (within ~1s).
//
// Unlike T4.1 (cursors, verification-only), T4.2 ships a REAL component (components/PresenceList.tsx):
// tldraw renders live cursors but NO roster UI, so the list is app code. It still adds no new source of
// truth — it READS presence useSync already broadcasts (ADR-0015). The realtime join/leave is a live
// WebSocket + two-context behaviour that Vitest/happy-dom cannot exercise (CONVENTIONS §5), so the
// roster's derivation is unit-tested (tests/board/presence-list.test.tsx) and the join/leave half is
// proven HERE, in the e2e lane — the only place a second client can actually join and then leave.
//
// SHAPE: reuse the presence-cursors harness (create board via POST /api/boards; afterEach DELETEs each
// id — never reset the shared DB; seed a deterministic identity via addInitScript BEFORE goto so the
// roster shows EXACT names + colors, not random Anon-xxxx). We assert on the RENDERED roster
// (data-testid="presence-member" rows) — the user-visible deliverable — and cross-check the editor's
// getCollaborators() count, all via expect.poll (no wall-clock sleeps).
//
// WHY getCollaborators() (not getCollaboratorsOnCurrentPage()): the roster reads the former so a peer on
// another tldraw page still counts as an active collaborator; the spec mirrors that.
//
// LEAVE is modelled by CLOSING the peer's browser context — its WebSocket closes, the room drops its
// session, and the peer's presence record is removed for everyone (the eviction path). The hard <1s NFR
// bound is NOT asserted (CI-flaky under next dev + single-worker Playwright; deferred to T6.3, per
// ADR-0012/0014); we assert CORRECTNESS: the roster grows on join and shrinks on leave to the right
// names within a generous propagation budget.
//
// PRECONDITION: DATABASE_URL must be set so the e2e sync server creates a SHARED room (docker compose
// up -d db first) — the same precondition as multiplayer.spec.ts / presence-cursors.spec.ts.

// Generous propagation budget for presence to settle over the WS under next dev + single-worker
// Playwright. We assert correctness, never the literal <1s AC-4.2 budget (deferred to T6.3).
const PROPAGATION_TIMEOUT_MS = 10_000;

const createdIds = new Set<string>();

// A deterministic identity seeded into localStorage BEFORE navigation so the roster shows the EXACT
// seeded name + color. `id` is a valid 21-char value and `color` is from IDENTITY_COLORS, so
// identitySchema accepts it verbatim (else a fresh random identity would be generated).
type SeedIdentity = { id: string; name: string; color: string };

const ALICE: SeedIdentity = {
  id: "alice00000000000000aa",
  name: "Alice Roster",
  color: IDENTITY_COLORS[0],
};
const BOB: SeedIdentity = {
  id: "bob000000000000000bbb",
  name: "Bob Roster",
  color: IDENTITY_COLORS[8],
};

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Open the board with a SEEDED identity. The init script runs BEFORE any page script on every
// navigation in this context, so localStorage holds the known identity before <BoardCanvas>'s mount
// effect reads it. Then wait for the canvas to mount AND the sync store to reach synced-remote (the
// editor is only published on window once <Tldraw store={syncStore}> mounts after the ws handshake).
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
// the given identity. Returns the context (for cleanup / closing to model a LEAVE) and the synced page.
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

// The visible roster: the trimmed text of each rendered presence row (data-testid="presence-member").
// This is the USER-FACING deliverable of AC-4.2 — what a collaborator actually sees in the list.
const rosterNames = (page: Page): Promise<string[]> =>
  page
    .getByTestId("presence-member")
    .allInnerTexts()
    .then((texts) => texts.map((t) => t.trim()));

// The editor's own count of peers (self-excluded), cross-checking the rendered roster against tldraw's
// presence query. getCollaborators() (NOT ...OnCurrentPage) so a peer on another page still counts.
// Returns -1 (NOT 0) when the editor isn't ready, so a `toBe(0)` zero-peer check passes only with a LIVE
// editor reporting zero — never coincidentally because __boardEditor was transiently undefined.
const peerCount = (page: Page): Promise<number> =>
  page.evaluate(() => window.__boardEditor?.getCollaborators().length ?? -1);

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test("AC-4.2 — the presence roster updates as a peer joins then leaves", async ({
  request,
  browser,
  baseURL,
}) => {
  const id = await createBoard(request, `e2e-roster-${Date.now()}`);

  // Alice opens the board alone. Her roster shows exactly ONE active collaborator: herself.
  const alice = await openInContext(browser, baseURL ?? "/", id, ALICE);
  // Tracks Bob's context for `finally` cleanup; nulled once we close it on the modelled LEAVE so we
  // don't double-close. The interactions below use the non-null `bob` const, so TS narrowing stays clean.
  let openBobContext: BrowserContext | null = null;

  try {
    await expect
      .poll(() => rosterNames(alice.page), { timeout: PROPAGATION_TIMEOUT_MS })
      .toHaveLength(1);
    // Self is always present and labelled.
    const aliceAlone = await rosterNames(alice.page);
    expect(aliceAlone[0]).toContain(ALICE.name);
    // No peers yet.
    expect(await peerCount(alice.page)).toBe(0);

    // JOIN: Bob opens the SAME board in his own context. Alice's roster must grow to 2 and now name Bob,
    // and the canvas-level peer count must reflect exactly one peer — the join propagated to everyone.
    const bob = await openInContext(browser, baseURL ?? "/", id, BOB);
    openBobContext = bob.context;

    await expect
      .poll(() => rosterNames(alice.page), { timeout: PROPAGATION_TIMEOUT_MS })
      .toHaveLength(2);
    await expect.poll(() => peerCount(alice.page), { timeout: PROPAGATION_TIMEOUT_MS }).toBe(1);

    const withBob = await rosterNames(alice.page);
    // The roster names BOTH active collaborators — self (Alice) and the new peer (Bob).
    expect(withBob.some((n) => n.includes(ALICE.name))).toBe(true);
    expect(withBob.some((n) => n.includes(BOB.name))).toBe(true);

    // Bob's OWN roster symmetrically shows both, proving the list updated "for everyone".
    await expect
      .poll(() => rosterNames(bob.page), { timeout: PROPAGATION_TIMEOUT_MS })
      .toHaveLength(2);

    // LEAVE: Bob closes his context (his WebSocket closes; the room drops his session). Alice's roster
    // must shrink back to 1 (just herself) and her peer count back to 0 — the leave propagated.
    await bob.context.close();
    openBobContext = null;

    await expect
      .poll(() => rosterNames(alice.page), { timeout: PROPAGATION_TIMEOUT_MS })
      .toHaveLength(1);
    await expect.poll(() => peerCount(alice.page), { timeout: PROPAGATION_TIMEOUT_MS }).toBe(0);

    const afterLeave = await rosterNames(alice.page);
    expect(afterLeave[0]).toContain(ALICE.name);
    // Bob is gone from the roster.
    expect(afterLeave.some((n) => n.includes(BOB.name))).toBe(false);
  } finally {
    if (openBobContext) await openBobContext.close();
    await alice.context.close();
  }
});
