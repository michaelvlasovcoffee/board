import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "@/lib/db/schema";

// T1.2 — DB-FREE route-handler tests. These ALWAYS run in `npm run verify` (no DATABASE_URL,
// no servers) and are the deterministic commit-gate coverage for every acceptance criterion's
// HTTP contract: AC-1.1 (201 create), AC-1.2 (200 list), AC-1.3 (200/404/400 rename),
// AC-1.4 (204/404/400 delete). The service layer (lib/boards/service.ts) is MOCKED so no row
// ever reaches Postgres; the live CRUD + FK cascade is confirmed separately by the
// DATABASE_URL-gated tests/boards/api.int.test.ts.
//
// Why mock the service (not the db): the handlers are thin adapters whose job is exactly
// "parse Request -> Zod-validate -> call service -> shape Response + status". Mocking the
// service isolates that adapter wiring (status codes, Zod->400, missing-row->404, the
// parseJsonBody catch->{} fallback) from the database entirely (ADR-0004 two-layer strategy).

const createBoard = vi.fn();
const listBoardsByIds = vi.fn();
const renameBoard = vi.fn();
const deleteBoard = vi.fn();

vi.mock("@/lib/boards/service", () => ({
  createBoard: (...args: unknown[]) => createBoard(...args),
  listBoardsByIds: (...args: unknown[]) => listBoardsByIds(...args),
  renameBoard: (...args: unknown[]) => renameBoard(...args),
  deleteBoard: (...args: unknown[]) => deleteBoard(...args),
}));

// Import the REAL route handlers (under test) after the mock is registered.
import { DELETE, PATCH } from "@/app/api/boards/[id]/route";
import { GET, POST } from "@/app/api/boards/route";

const VALID_ID = "abcdefghijklmnopqrstu"; // 21 url-safe chars, matches boardIdSchema.

function sampleBoard(overrides: Partial<Board> = {}): Board {
  const now = new Date("2026-06-06T00:00:00.000Z");
  return {
    id: VALID_ID,
    name: "Untitled board",
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: null,
    ...overrides,
  };
}

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// A request whose body is NOT valid JSON — drives the parseJsonBody try/catch.
function rawBodyRequest(url: string, method: string, raw: string): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: raw,
  });
}

function patchContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/boards (AC-1.1)", () => {
  it("returns 201 with the created board for a valid named body", async () => {
    const board = sampleBoard({ name: "My board" });
    createBoard.mockResolvedValue(board);

    const res = await POST(jsonRequest("http://test/api/boards", "POST", { name: "My board" }));

    expect(res.status).toBe(201);
    const json = (await res.json()) as Board;
    expect(json.id).toBe(VALID_ID);
    expect(json.name).toBe("My board");
    // The handler forwards the validated body to the service unchanged.
    expect(createBoard).toHaveBeenCalledTimes(1);
    expect(createBoard.mock.calls[0]?.[1]).toEqual({ name: "My board" });
  });

  it("returns 201 and forwards an empty body (name defaults at the service/DB layer)", async () => {
    createBoard.mockResolvedValue(sampleBoard());

    const res = await POST(jsonRequest("http://test/api/boards", "POST", {}));

    expect(res.status).toBe(201);
    expect(createBoard.mock.calls[0]?.[1]).toEqual({});
  });

  it("returns 400 and does NOT call the service for an invalid (non-string) name", async () => {
    const res = await POST(jsonRequest("http://test/api/boards", "POST", { name: 123 }));

    expect(res.status).toBe(400);
    expect(createBoard).not.toHaveBeenCalled();
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe("invalid request body");
  });

  it("returns 400 for an oversized name (>200 chars)", async () => {
    const res = await POST(
      jsonRequest("http://test/api/boards", "POST", { name: "x".repeat(201) }),
    );

    expect(res.status).toBe(400);
    expect(createBoard).not.toHaveBeenCalled();
  });

  it("returns 400 for a whitespace-only name", async () => {
    const res = await POST(jsonRequest("http://test/api/boards", "POST", { name: "   " }));

    expect(res.status).toBe(400);
    expect(createBoard).not.toHaveBeenCalled();
  });

  it("treats a malformed-JSON body as empty and still returns 201 (parseJsonBody catch branch)", async () => {
    createBoard.mockResolvedValue(sampleBoard());

    const res = await POST(rawBodyRequest("http://test/api/boards", "POST", "not json {"));

    expect(res.status).toBe(201);
    // Malformed JSON -> {} -> valid POST body (name optional) -> service called with {}.
    expect(createBoard).toHaveBeenCalledTimes(1);
    expect(createBoard.mock.calls[0]?.[1]).toEqual({});
  });
});

describe("GET /api/boards (AC-1.2 — scoped to the caller's known ids)", () => {
  function getRequest(query = ""): Request {
    return new Request(`http://test/api/boards${query}`, { method: "GET" });
  }

  it("returns 200 with metadata for ONLY the requested known ids", async () => {
    const rows = [
      sampleBoard({ id: "aaaaaaaaaaaaaaaaaaaaa", name: "first" }),
      sampleBoard({ id: "bbbbbbbbbbbbbbbbbbbbb", name: "second" }),
    ];
    listBoardsByIds.mockResolvedValue(rows);

    const res = await GET(getRequest("?ids=aaaaaaaaaaaaaaaaaaaaa,bbbbbbbbbbbbbbbbbbbbb"));

    expect(res.status).toBe(200);
    const json = (await res.json()) as Board[];
    expect(json.map((b) => b.id)).toEqual(["aaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbb"]);
    // The handler forwards exactly the requested ids to the SCOPED service function.
    expect(listBoardsByIds).toHaveBeenCalledTimes(1);
    expect(listBoardsByIds.mock.calls[0]?.[1]).toEqual([
      "aaaaaaaaaaaaaaaaaaaaa",
      "bbbbbbbbbbbbbbbbbbbbb",
    ]);
  });

  it("returns 200 with [] and queries with NO ids when the ids param is absent (no global dump)", async () => {
    listBoardsByIds.mockResolvedValue([]);

    const res = await GET(getRequest());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    // Critical (ADR-0008): a missing ids param must scope to [], never list every board.
    expect(listBoardsByIds.mock.calls[0]?.[1]).toEqual([]);
  });

  it("drops malformed ids and dedupes before querying (NFR-4)", async () => {
    listBoardsByIds.mockResolvedValue([]);

    await GET(getRequest("?ids=aaaaaaaaaaaaaaaaaaaaa,short,!!!bad!!!,aaaaaaaaaaaaaaaaaaaaa"));

    // Only the one well-formed id survives, deduped.
    expect(listBoardsByIds.mock.calls[0]?.[1]).toEqual(["aaaaaaaaaaaaaaaaaaaaa"]);
  });
});

describe("PATCH /api/boards/[id] (AC-1.3)", () => {
  it("returns 200 with the renamed board for a valid id + body", async () => {
    const updated = sampleBoard({ name: "after" });
    renameBoard.mockResolvedValue(updated);

    const res = await PATCH(
      jsonRequest(`http://test/api/boards/${VALID_ID}`, "PATCH", { name: "after" }),
      patchContext(VALID_ID),
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as Board;
    expect(json.name).toBe("after");
    expect(renameBoard).toHaveBeenCalledTimes(1);
    // id + trimmed name forwarded to the service.
    expect(renameBoard.mock.calls[0]?.[1]).toBe(VALID_ID);
    expect(renameBoard.mock.calls[0]?.[2]).toBe("after");
  });

  it("returns 404 when the service reports no matching board (undefined)", async () => {
    renameBoard.mockResolvedValue(undefined);

    const res = await PATCH(
      jsonRequest(`http://test/api/boards/${VALID_ID}`, "PATCH", { name: "x" }),
      patchContext(VALID_ID),
    );

    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe("board not found");
  });

  it("returns 400 and never calls the service for a malformed id (too short)", async () => {
    const res = await PATCH(
      jsonRequest("http://test/api/boards/short", "PATCH", { name: "x" }),
      patchContext("short"),
    );

    expect(res.status).toBe(400);
    expect(renameBoard).not.toHaveBeenCalled();
  });

  it("returns 400 for an id with non-url-safe characters", async () => {
    const badId = "!@#$%^&*()_+{}|:<>?abc"; // 21 chars but illegal alphabet.
    const res = await PATCH(
      jsonRequest(`http://test/api/boards/${badId}`, "PATCH", { name: "x" }),
      patchContext(badId),
    );

    expect(res.status).toBe(400);
    expect(renameBoard).not.toHaveBeenCalled();
  });

  it("returns 400 and never calls the service for an invalid (empty) name", async () => {
    const res = await PATCH(
      jsonRequest(`http://test/api/boards/${VALID_ID}`, "PATCH", { name: "   " }),
      patchContext(VALID_ID),
    );

    expect(res.status).toBe(400);
    expect(renameBoard).not.toHaveBeenCalled();
  });

  it("returns 400 when the body is missing the required name", async () => {
    const res = await PATCH(
      jsonRequest(`http://test/api/boards/${VALID_ID}`, "PATCH", {}),
      patchContext(VALID_ID),
    );

    expect(res.status).toBe(400);
    expect(renameBoard).not.toHaveBeenCalled();
  });

  it("returns 400 for a malformed-JSON body (parseJsonBody catch -> {} -> name required)", async () => {
    const res = await PATCH(
      rawBodyRequest(`http://test/api/boards/${VALID_ID}`, "PATCH", "<<<not json>>>"),
      patchContext(VALID_ID),
    );

    expect(res.status).toBe(400);
    expect(renameBoard).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/boards/[id] (AC-1.4)", () => {
  it("returns 204 with no body when the service deletes a row", async () => {
    deleteBoard.mockResolvedValue(true);

    const res = await DELETE(
      jsonRequest(`http://test/api/boards/${VALID_ID}`, "DELETE"),
      patchContext(VALID_ID),
    );

    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(deleteBoard).toHaveBeenCalledTimes(1);
    expect(deleteBoard.mock.calls[0]?.[1]).toBe(VALID_ID);
  });

  it("returns 404 when the service reports no matching board (false)", async () => {
    deleteBoard.mockResolvedValue(false);

    const res = await DELETE(
      jsonRequest(`http://test/api/boards/${VALID_ID}`, "DELETE"),
      patchContext(VALID_ID),
    );

    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe("board not found");
  });

  it("returns 400 and never calls the service for a malformed id", async () => {
    const res = await DELETE(
      jsonRequest("http://test/api/boards/bad!", "DELETE"),
      patchContext("bad!"),
    );

    expect(res.status).toBe(400);
    expect(deleteBoard).not.toHaveBeenCalled();
  });
});

// T6.2 (NFR-4 "API routes are CSRF-safe") — the cumulative-review resolution of the CSRF posture for
// the MUTATING boards routes (POST/PATCH/DELETE). ADR-0020 records the decision: these routes are
// CSRF-safe BY CONSTRUCTION, not by an Origin/same-site check, because the app has NO ambient
// credentials — no auth, no cookies, no sessions (the capability-URL model, ARCHITECTURE §6). Classic
// CSRF rides a victim's ambient credentials a browser auto-attaches cross-site; with none to ride, a
// forged cross-site request carries nothing it couldn't already send, and the real secret is the
// unguessable board id (it never travels in an ambient cookie, only in the URL the holder controls).
//
// These tests are the EXECUTABLE form of that decision (so the posture can't silently regress):
//   1. No mutating route sets a `Set-Cookie` — there is provably no ambient credential to MINT, which
//      is the entire premise of "safe by construction". The day someone adds a session cookie, these
//      go RED and force the Origin-check question to be reopened (proven a real gate: a route that
//      sets a cookie fails them).
//   2. The mutation's outcome is INDEPENDENT of a forged request `Cookie` AND a forged `Origin` — a
//      header the handler CAN observe changes neither the status nor the service call, so there is
//      provably no ambient credential to RIDE, and the routes do not (and need not) gate on Origin.
//      Both `Cookie` and `Origin` are Fetch "forbidden header names" that happy-dom's Request strips
//      when passed via the CONSTRUCTOR's `headers` init — BUT `headers.set(name, …)` after construction
//      IS retained and observable to the handler (verified), so each test below sets the forged header
//      that way and first asserts it is observable. That makes these REAL gates (a route that branched
//      on the cookie/Origin would turn them RED), not the false gate a stripped constructor header would
//      create. (An earlier draft wrongly claimed Origin was untestable; corrected in T6.2 — ADR-0020.)
describe("mutating /api/boards routes are CSRF-safe by construction (T6.2 / NFR-4, ADR-0020)", () => {
  // A request carrying a forged ambient credential (a Cookie a CSRF attack would rely on a browser to
  // auto-attach). CARE: `Cookie`, like `Origin`, is a Fetch "forbidden header name" that happy-dom's
  // Request strips when passed via the constructor's `headers` init — so we set it AFTER construction
  // (`headers.set`), which the environment DOES retain (verified: get("cookie") is then non-null). This
  // makes the cookie genuinely visible to the handler, so an assertion that the route's outcome ignores
  // it is a REAL gate: a route that branched on the cookie (e.g. returned 403 on `session=`) would
  // produce a different status and turn these RED. Each test below asserts that precondition first.
  function cookieBearingRequest(url: string, method: string, body?: unknown): Request {
    const req = new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    req.headers.set("cookie", "session=forged-victim-session; csrf=forged");
    return req;
  }

  // A request carrying a forged cross-site `Origin` (what a CSRF page would send). Like `Cookie`,
  // `Origin` is a forbidden header stripped by the Request constructor but RETAINED via headers.set —
  // so the handler can observe it, making "the route ignores Origin" a REAL gate (a route that added a
  // same-site/Origin check would branch on this and turn the test RED). This is the coverage the
  // earlier draft wrongly believed impossible.
  function originBearingRequest(url: string, method: string, body?: unknown): Request {
    const req = new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    req.headers.set("origin", "https://evil.example");
    return req;
  }

  it("POST sets no Set-Cookie (no ambient credential exists to mint/ride)", async () => {
    createBoard.mockResolvedValue(sampleBoard());
    const res = await POST(jsonRequest("http://test/api/boards", "POST", {}));
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("PATCH sets no Set-Cookie", async () => {
    renameBoard.mockResolvedValue(sampleBoard({ name: "x" }));
    const res = await PATCH(
      jsonRequest(`http://test/api/boards/${VALID_ID}`, "PATCH", { name: "x" }),
      patchContext(VALID_ID),
    );
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("DELETE sets no Set-Cookie", async () => {
    deleteBoard.mockResolvedValue(true);
    const res = await DELETE(
      jsonRequest(`http://test/api/boards/${VALID_ID}`, "DELETE"),
      patchContext(VALID_ID),
    );
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("POST outcome is independent of a forged request Cookie (no ambient credential to ride)", async () => {
    const board = sampleBoard({ name: "cookie test" });
    createBoard.mockResolvedValue(board);

    const request = cookieBearingRequest("http://test/api/boards", "POST", { name: "cookie test" });
    // Precondition: the forged cookie is genuinely observable to the handler, so its indifference is a
    // REAL gate (not a vacuous one a stripped header would create).
    expect(request.headers.get("cookie")).toContain("session=");
    const res = await POST(request);

    // The route ignores the cookie entirely: it decides purely on the validated body, exactly as a
    // no-cookie request would. There is no session for a forged cookie to authenticate AS (ADR-0020).
    expect(res.status).toBe(201);
    expect(createBoard).toHaveBeenCalledTimes(1);
    expect(createBoard.mock.calls[0]?.[1]).toEqual({ name: "cookie test" });
  });

  it("PATCH outcome is independent of a forged request Cookie (validates body + id the same way)", async () => {
    renameBoard.mockResolvedValue(sampleBoard({ name: "renamed" }));

    const request = cookieBearingRequest(`http://test/api/boards/${VALID_ID}`, "PATCH", {
      name: "renamed",
    });
    expect(request.headers.get("cookie")).toContain("session=");
    const res = await PATCH(request, patchContext(VALID_ID));

    expect(res.status).toBe(200);
    expect(renameBoard).toHaveBeenCalledTimes(1);
    expect(renameBoard.mock.calls[0]?.[2]).toBe("renamed");
  });

  it("DELETE outcome is independent of a forged request Cookie", async () => {
    deleteBoard.mockResolvedValue(true);

    const request = cookieBearingRequest(`http://test/api/boards/${VALID_ID}`, "DELETE");
    expect(request.headers.get("cookie")).toContain("session=");
    const res = await DELETE(request, patchContext(VALID_ID));

    expect(res.status).toBe(204);
    expect(deleteBoard).toHaveBeenCalledTimes(1);
  });

  it("POST outcome is independent of a forged cross-site Origin (no same-site gate, by design)", async () => {
    const board = sampleBoard({ name: "origin test" });
    createBoard.mockResolvedValue(board);

    const request = originBearingRequest("http://test/api/boards", "POST", { name: "origin test" });
    // Precondition: the forged Origin is genuinely observable to the handler (set via headers.set), so
    // its indifference is a REAL gate — a route that rejected a cross-site Origin would 403 here.
    expect(request.headers.get("origin")).toBe("https://evil.example");
    const res = await POST(request);

    // The route admits it on the validated body alone, exactly as a no-Origin request would: there is
    // no ambient credential a cross-site page could ride, so an Origin check would buy nothing (ADR-0020).
    expect(res.status).toBe(201);
    expect(createBoard).toHaveBeenCalledTimes(1);
  });

  it("PATCH outcome is independent of a forged cross-site Origin", async () => {
    renameBoard.mockResolvedValue(sampleBoard({ name: "renamed" }));

    const request = originBearingRequest(`http://test/api/boards/${VALID_ID}`, "PATCH", {
      name: "renamed",
    });
    expect(request.headers.get("origin")).toBe("https://evil.example");
    const res = await PATCH(request, patchContext(VALID_ID));

    expect(res.status).toBe(200);
    expect(renameBoard).toHaveBeenCalledTimes(1);
  });
});
