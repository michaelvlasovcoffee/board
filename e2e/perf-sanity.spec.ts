import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { TLShapeId } from "tldraw";
import { percentile } from "@/lib/perf";

// T6.3 — Perf sanity against NFR-1 (latency) and NFR-2 (concurrency). This is the FINAL ROADMAP task
// before the Phase 6 exit gate; it's the one place the literal latency/throughput NFRs are exercised.
// Every prior realtime task (T3.1/T3.2/T4.1–4.3, ADR-0007/0012/0013/0014/0015/0016) deliberately
// asserted only correctness ("appears"/"converges") under a generous poll and deferred the hard
// <200ms / ≥10-concurrent bounds here. T6.3 is a SANITY gate, not a strict CI assertion:
//
//   • NFR-2 (concurrency — a single board supports ≥10 concurrent collaborators): open ONE board in
//     N≥10 independent browser contexts (each its own ws connection + identity), wait all reach
//     synced-remote, then have ALL N create a shape CONCURRENTLY (N simultaneous writers) and assert
//     EVERY context converges to the same N-shape set — ≥10 concurrent collaborators editing at once
//     with no lost updates — and that /debug/rooms reports ONE shared warm room for them all. This is
//     the genuine NFR-2 correctness property; it's a hard PASS/FAIL gate.
//
//   • NFR-1 (latency — remote canvas change visible to peers < 200ms p50 on local network; cursor
//     updates throttled/coalesced): measure round-trip propagation across K samples. Each sample stamps
//     a UNIQUE monotonic value on the mover's shape; the instant that exact value lands in the PEER's
//     tldraw store is captured by an in-browser store listener (store.listen), NOT by an out-of-process
//     Playwright `expect.poll`. This matters: `expect.poll` uses default intervals [100,250,500,1000]ms,
//     so it could not OBSERVE an arrival sooner than ~100ms regardless of true speed — its samples would
//     be a poll-quantization artifact (~100ms floor) + per-evaluate CDP overhead, not propagation. The
//     store listener fires synchronously inside the peer page the moment the record updates, so the
//     measured number is a genuine sub-poll-resolution propagation figure. We compute p50/p95, LOG the
//     actual numbers, and assert p50 under a GENEROUS sanity ceiling — NOT a hard 200ms gate. Per
//     ADR-0012: a literal 200ms pass/fail under `next dev` + single-worker Playwright measures cold
//     compiles / the shared dev server (the HARNESS), not the product.
//
// PRECONDITION (same as multiplayer/presence/persistence specs): DATABASE_URL set so the e2e sync
// server creates a SHARED room (docker compose up -d db first); SYNC_DEBUG=1 in playwright.config
// exposes /debug/rooms; ALLOWED_ORIGINS includes the web origin so `useSync` reaches OPEN.

const SYNC_PORT = process.env.SYNC_PORT ?? "5858";

// A generous propagation budget — NOT the NFR-1 <200ms latency gate (that's measured, logged, and
// sanity-checked separately below). Just enough headroom that a real broadcast settles under `next dev`
// + single-worker Playwright with many live contexts.
const PROPAGATION_TIMEOUT_MS = 15_000;

// NFR-2: number of concurrent collaborators on one board. The NFR floor is ≥10; we open exactly the
// floor (12 would also pass) — kept modest so the per-IP rate limiter (SYNC_RATE_LIMIT=30 / 1s window
// in playwright.config) has comfortable headroom for a 10-socket burst from 127.0.0.1, and so 10 live
// tldraw editors don't exhaust the single CI machine.
const CONCURRENT_CLIENTS = 10;

// NFR-1: number of latency round-trip samples to take. 20 keeps p50/p95 stable AND makes p95 a GENUINE
// percentile (nearest-rank rank=ceil(0.95*20)=19 → the 19th of 20, with one sample above it) rather than
// literally max(samples) — which is what a smaller N (e.g. 12 → rank 12 = max) would mislabel as "p95"
// (review). Still well under the per-test timeout (each sample is ~tens of ms).
const LATENCY_SAMPLES = 20;

// NFR-1 SANITY CEILING for p50 round-trip propagation. WELL above the 200ms product target on purpose:
// we are proving there is no PATHOLOGICAL lag under the dev harness, not certifying the 200ms budget
// (which would measure the harness, not the product — ADR-0012). The actual p50/p95 are logged so the
// real numbers are visible; only this generous ceiling is asserted. NOTE: the per-sample number is
// measured by an in-browser store listener (no ~100ms `expect.poll` floor), so the logged figures are a
// real propagation measurement, not a poll-quantization artifact — but they're still observed under the
// dev harness, so we LOG them for visibility and assert only this generous ceiling, never a hard 200ms.
const LATENCY_P50_SANITY_CEILING_MS = 2_000;

const createdIds = new Set<string>();

async function createBoard(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/boards", { data: { name } });
  expect(res.status()).toBe(201);
  const board = (await res.json()) as { id: string };
  createdIds.add(board.id);
  return board.id;
}

// Open the board and wait until tldraw has mounted AND the sync store reached synced-remote — the
// editor is only published on window once <Tldraw store={syncStore}> mounts (gated on the ws handshake
// completing), so waiting for the editor implicitly waits for the handshake. A generous per-context
// wait because with many concurrent contexts each handshake/mount can take longer.
async function openBoard(page: Page, id: string): Promise<void> {
  await page.goto(`/board/${id}`);
  await expect(page.locator(".tl-canvas")).toBeVisible();
  await page.waitForFunction(() => window.__boardEditor !== undefined, undefined, {
    timeout: 20_000,
  });
}

// Open a board in a brand-new browser context (its own ws connection + identity, no shared storage).
async function openInContext(
  browser: Browser,
  baseURL: string,
  id: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  await openBoard(page, id);
  return { context, page };
}

// Sorted array of the page's shape ids (as strings) — the convergence fingerprint. Contexts reporting
// the same sorted ids hold the same shape SET (no lost updates).
const sortedShapeIds = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...(window.__boardEditor?.getCurrentPageShapeIds() ?? [])].map(String).sort(),
  );

// Create a geo (rectangle) shape and return the id tldraw assigned (we let tldraw mint the id — passing
// a branded id into the generic createShape triggers an excessively-deep type instantiation).
async function createRectangle(page: Page): Promise<TLShapeId> {
  return page.evaluate(() => {
    const editor = window.__boardEditor;
    if (!editor) throw new Error("editor not ready");
    const before = new Set(editor.getCurrentPageShapeIds());
    editor.createShape({ type: "geo", x: 120, y: 120 });
    const created = [...editor.getCurrentPageShapeIds()].find((sid) => !before.has(sid));
    if (!created) throw new Error("createShape did not add a shape");
    return created;
  });
}

// Set one shape's x to an exact value on the mover's editor (the stamped, unique latency value).
async function setShapeX(page: Page, shapeId: TLShapeId, x: number): Promise<void> {
  await page.evaluate(
    ([sid, value]) => {
      const editor = window.__boardEditor;
      if (!editor) throw new Error("editor not ready");
      editor.updateShape({ id: sid as unknown as TLShapeId, type: "geo", x: value as number });
    },
    [String(shapeId), x] as const,
  );
}

// Measure ONE round-trip propagation sample WITHOUT the ~100ms `expect.poll` quantization floor.
//
// The instrument lives inside the PEER's page: it marks t0 with `performance.now()`, registers a
// `store.listen` callback, then resolves with `performance.now() - t0` the instant the shape's x equals
// the stamped value (or rejects on timeout). Crucially t0 is taken AFTER the listener is registered and
// just BEFORE we trigger the mover's change, so the measured interval spans exactly: mover stamp →
// network → peer store apply → listener fire. There is no poll cadence in that path, so a sub-100ms
// propagation is actually observable (the old `expect.poll` could not see an arrival before its first
// ~100ms tick, making any logged p50 a poll-quantization artifact, not a real measurement).
//
// We deliberately keep a single clock (the peer's `performance.now()`) to avoid cross-realm clock skew:
// the listener's "armed at" timestamp and its "arrived at" timestamp are taken in the SAME JS realm.
// The mover's stamp is triggered from Node in-between; the tiny Node→CDP→mover overhead to KICK the
// change off is included (it's part of an end-to-end "remote change visible to peer" round-trip), but
// the OBSERVATION side carries no poll floor — which is the artifact the old instrument suffered from.
async function measureRoundTripMs(
  moverPage: Page,
  peerPage: Page,
  shapeId: TLShapeId,
  stamped: number,
  timeoutMs: number,
): Promise<number> {
  // Arm the peer-side listener+timer FIRST and get back a promise that settles on arrival/timeout.
  const armed = peerPage.evaluate(
    ([sid, value, timeout]) =>
      new Promise<number>((resolve, reject) => {
        const editor = window.__boardEditor;
        if (!editor) {
          reject(new Error("peer editor not ready"));
          return;
        }
        const id = sid as unknown as TLShapeId;
        const target = value as number;
        // Already there? (shouldn't be — values are unique & monotonic — but be safe.)
        if (editor.getShape(id)?.x === target) {
          resolve(0);
          return;
        }
        let done = false;
        const finish = (fn: () => void) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          unlisten();
          fn();
        };
        const t0 = performance.now();
        const unlisten = editor.store.listen(
          () => {
            if (editor.getShape(id)?.x === target) {
              finish(() => resolve(performance.now() - t0));
            }
          },
          // Only remote (peer-originated) document changes can carry the propagated value.
          { source: "remote", scope: "document" },
        );
        const timer = setTimeout(() => {
          finish(() =>
            reject(new Error(`stamped value ${target} not seen by peer in ${timeout}ms`)),
          );
        }, timeout as number);
      }),
    [String(shapeId), stamped, timeoutMs] as const,
  );

  // With the listener live, trigger the mover's change. The peer-side promise now resolves the moment
  // the value lands in the peer store — no poll quantization on the observation path.
  await setShapeX(moverPage, shapeId, stamped);
  return armed;
}

// Wait until `page`'s editor SEES at least one collaborator — proves the two clients are mutually
// present on the room before we start timing (the NFR-1 case wants two ALREADY-synced peers).
async function waitForCollaborator(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__boardEditor?.getCollaborators().length ?? 0), {
      timeout: PROPAGATION_TIMEOUT_MS,
    })
    .toBeGreaterThan(0);
}

// The live registry's view for one board: { size, warm }. size = number of warm rooms in the whole
// registry; warm = whether this board id has a warm room. Used to prove ONE shared room serves all N.
async function roomsDebug(
  request: APIRequestContext,
  boardId: string,
): Promise<{ size: number; warm: boolean }> {
  const res = await request.get(`http://localhost:${SYNC_PORT}/debug/rooms?id=${boardId}`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as { size: number; warm: boolean };
}

test.afterEach(async ({ request }) => {
  for (const id of createdIds) {
    await request.delete(`/api/boards/${id}`);
  }
  createdIds.clear();
});

test.describe("T6.3 — perf sanity (NFR-1 latency, NFR-2 concurrency)", () => {
  // 10 live Chromium contexts each mounting a full tldraw editor + ws connection is heavy; give this
  // suite extra wall-clock headroom over the default 30s so per-context handshakes + propagation don't
  // approach the test timeout under load.
  test.setTimeout(120_000);

  test("NFR-2 — a single board sustains ≥10 concurrent collaborators on ONE shared room, conflict-free", async ({
    request,
    browser,
    baseURL,
  }) => {
    const id = await createBoard(request, `e2e-perf-concurrency-${Date.now()}`);

    // Open the board in N≥10 INDEPENDENT contexts. Each newContext is its own ws socket + identity, so
    // this is N genuine concurrent collaborators (not N tabs sharing one connection). Opened
    // sequentially with awaited handshakes — that naturally staggers the 10 ws connects so the per-IP
    // limiter (30/1s) has ample headroom, and bounds peak memory.
    const clients: { context: BrowserContext; page: Page }[] = [];
    try {
      for (let i = 0; i < CONCURRENT_CLIENTS; i++) {
        clients.push(await openInContext(browser, baseURL ?? "/", id));
      }

      // All N editors mounted + synced (window.__boardEditor defined means the ws handshake completed).
      expect(clients).toHaveLength(CONCURRENT_CLIENTS);
      for (const c of clients) {
        expect(await c.page.evaluate(() => window.__boardEditor !== undefined)).toBe(true);
      }

      // The registry serves a single SHARED room for all N — warm for this id. We assert `warm` (this
      // board has exactly one in-registry room serving every context) but NOT `size === 1`: the
      // registry is process-wide across the single Playwright worker, so a room from a PRIOR spec whose
      // board was deleted in its afterEach may still be evicting (eviction is async, last-leave-driven)
      // and inflate the global count. The true single-shared-room proof is the convergence below: if
      // room-sharing were broken each context would get its OWN room and the 10 would never converge —
      // the same real-gate reasoning as ADR-0012 (verified by breaking getOrCreateRoom).
      const debug = await roomsDebug(request, id);
      expect(debug.warm).toBe(true);
      expect(debug.size).toBeGreaterThanOrEqual(1);

      // ALL N collaborators create a shape CONCURRENTLY (Promise.all → N simultaneous writers, diffs
      // crossing on the wire), then EVERY context must converge to the SAME N-shape set — the union of
      // all N concurrently-created ids. This proves the real NFR-2 property: ≥10 concurrent collaborators
      // editing at once with NO lost updates (not merely one writer fanning out to N readers).
      const created = await Promise.all(clients.map((c) => createRectangle(c.page)));
      const expected = created.map(String).sort();
      // Sanity: N distinct shapes were minted (each context created its own).
      expect(new Set(expected).size).toBe(CONCURRENT_CLIENTS);

      for (const c of clients) {
        await expect
          .poll(() => sortedShapeIds(c.page), { timeout: PROPAGATION_TIMEOUT_MS })
          .toEqual(expected);
      }

      // Still a single shared warm room for this board after all N writes converged (the 10 contexts did
      // NOT spawn extra rooms for this id).
      const debugAfter = await roomsDebug(request, id);
      expect(debugAfter.warm).toBe(true);
      expect(debugAfter.size).toBeGreaterThanOrEqual(1);
    } finally {
      for (const c of clients) {
        await c.context.close();
      }
    }
  });

  test("NFR-1 — p50 round-trip propagation is under the sanity ceiling (actual p50/p95 logged)", async ({
    request,
    browser,
    baseURL,
  }) => {
    const id = await createBoard(request, `e2e-perf-latency-${Date.now()}`);

    // Two already-synced peers that can SEE each other (the NFR-1 scenario: a remote change visible to
    // a synced peer).
    const mover = await openInContext(browser, baseURL ?? "/", id);
    const peer = await openInContext(browser, baseURL ?? "/", id);

    try {
      await waitForCollaborator(mover.page);
      await waitForCollaborator(peer.page);

      // Seed one shared shape and wait for the peer to see it, so every sample below edits the SAME
      // already-replicated record (we measure propagation of an UPDATE, not the first create).
      const shapeId = await createRectangle(mover.page);
      await expect
        .poll(() => sortedShapeIds(peer.page), { timeout: PROPAGATION_TIMEOUT_MS })
        .toEqual([String(shapeId)]);

      const samples: number[] = [];
      // Each sample stamps a UNIQUE, strictly-monotonic value (1000 + sample index * 100) and waits for
      // the peer to SEE THAT EXACT value before recording the elapsed — so a sample can NEVER latch on
      // stale or mid-flight state (the eventual-consistency trap from ADR-0012 §3). The unique value is
      // the whole point: a naive "did x change" read could pass on a previous sample's value.
      //
      // The elapsed is measured by an IN-BROWSER store listener on the peer (measureRoundTripMs), which
      // fires the instant the record lands — NOT by an out-of-process `expect.poll` whose default
      // [100,250,500,1000]ms cadence could not observe an arrival before ~100ms, making any logged p50 a
      // poll-quantization artifact rather than a real propagation number.
      for (let i = 0; i < LATENCY_SAMPLES; i++) {
        const stamped = 1000 + i * 100;
        samples.push(
          await measureRoundTripMs(mover.page, peer.page, shapeId, stamped, PROPAGATION_TIMEOUT_MS),
        );
      }

      expect(samples).toHaveLength(LATENCY_SAMPLES);
      const p50 = percentile(samples, 50);
      const p95 = percentile(samples, 95);
      expect(p50).not.toBeNull();
      expect(p95).not.toBeNull();

      // LOG the actual measured numbers (NFR-1 visibility) — the product target is <200ms p50; we
      // record what the dev harness actually delivers without making it a hard gate.
      console.log(
        `[T6.3 NFR-1] round-trip propagation over ${LATENCY_SAMPLES} samples: ` +
          `p50=${(p50 ?? 0).toFixed(1)}ms, p95=${(p95 ?? 0).toFixed(1)}ms ` +
          `(product target <200ms p50; asserted under generous sanity ceiling ${LATENCY_P50_SANITY_CEILING_MS}ms)`,
      );

      // SANITY assertion (not the literal 200ms budget — ADR-0012): p50 must be well under a generous
      // ceiling, proving no pathological lag. A broken/slow broadcast would blow past this.
      expect(p50 ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(LATENCY_P50_SANITY_CEILING_MS);
    } finally {
      await mover.context.close();
      await peer.context.close();
    }
  });
});
