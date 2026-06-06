import { describe, expect, it } from "vitest";
import { buildShareUrl } from "@/lib/boards/share";

// T5.4 — pure share-link builder (AC-6.2). The board's unguessable id is the ONLY credential needed
// to join (capability-URL model), so the share URL is just <origin>/board/<id>. Pure + framework-
// agnostic so it lives in the fast `verify` lane (no clipboard, no DOM here).

const ID = "abcdefghijklmnopqrstu"; // a well-formed 21-char board id

describe("buildShareUrl", () => {
  it("produces <origin>/board/<id> from a plain https origin", () => {
    expect(buildShareUrl("https://board.example", ID)).toBe(`https://board.example/board/${ID}`);
  });

  it("works for an http origin (local dev)", () => {
    expect(buildShareUrl("http://localhost:3000", ID)).toBe(`http://localhost:3000/board/${ID}`);
  });

  it("strips a trailing slash from the origin so the path is never doubled", () => {
    expect(buildShareUrl("https://board.example/", ID)).toBe(`https://board.example/board/${ID}`);
  });

  it("ignores any path/query/hash on the origin and uses only its origin", () => {
    // A caller passing window.location.href (which includes the current path) must still yield a
    // clean board URL rooted at the origin — the id is the only credential, nothing else leaks in.
    expect(buildShareUrl("https://board.example/boards?x=1#y", ID)).toBe(
      `https://board.example/board/${ID}`,
    );
  });

  it("rejects a malformed board id (only an unguessable id is a valid credential)", () => {
    expect(() => buildShareUrl("https://board.example", "not-a-real-id")).toThrow();
  });

  it("rejects a non-http(s) or unparseable origin", () => {
    expect(() => buildShareUrl("not a url", ID)).toThrow();
    expect(() => buildShareUrl("ftp://board.example", ID)).toThrow();
  });
});
