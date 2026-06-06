import { describe, expect, it, vi } from "vitest";
import { createLogger, type LogRecord } from "@/server/logger";

// T5.3 (NFR-6) — the pure, server-only structured logger. The sync server's four named event classes
// (connect / disconnect / persist success+failure / errors) must be emitted as single-line JSON
// records `{ ts, level, event, ...fields }` so they are machine-parseable. This is the LOGIC gate:
// the logger takes INJECTED sinks (a fake write function / captured array) so the unit lane asserts on
// captured records, not real process.stdout/stderr output (the /healthz endpoint half is e2e, since
// happy-dom can't run the ws/http server). SERVER-ONLY — the web app must never import this module.

// Capture the lines written to each sink as parsed records, so the tests assert on structure not text.
function makeSinks() {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  return {
    stdout: (line: string) => stdoutLines.push(line),
    stderr: (line: string) => stderrLines.push(line),
    stdoutLines,
    stderrLines,
    stdoutRecords: () => stdoutLines.map((l) => JSON.parse(l) as LogRecord),
    stderrRecords: () => stderrLines.map((l) => JSON.parse(l) as LogRecord),
  };
}

describe("createLogger — structured records", () => {
  it("emits a record with { ts, level, event } plus the supplied fields (NFR-6.e)", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr });

    log.info("connect", { boardId: "board-1", sessionId: "sess-1" });

    expect(sinks.stdoutLines).toHaveLength(1);
    const record = sinks.stdoutRecords()[0];
    expect(record).toMatchObject({
      level: "info",
      event: "connect",
      boardId: "board-1",
      sessionId: "sess-1",
    });
    // `ts` is an ISO timestamp string present on every record.
    expect(typeof record?.ts).toBe("string");
    expect(Number.isNaN(Date.parse(record?.ts ?? ""))).toBe(false);
  });

  it("serializes each record to a SINGLE parseable line (JSON.parse round-trips, NFR-6.e)", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr });

    log.info("disconnect", { boardId: "board-2", sessionId: "sess-2" });

    const line = sinks.stdoutLines[0] ?? "";
    // Exactly one line: no embedded newline (NDJSON — one object per line).
    expect(line.includes("\n")).toBe(false);
    // And it round-trips through JSON.parse without throwing.
    expect(() => JSON.parse(line)).not.toThrow();
  });

  it("calls the sink exactly once per log call", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr });

    log.info("connect", { boardId: "b" });
    log.info("disconnect", { boardId: "b" });

    expect(sinks.stdoutLines).toHaveLength(2);
    expect(sinks.stderrLines).toHaveLength(0);
  });

  it("preserves discrete fields verbatim (boardId/sessionId/ip not interpolated, NFR-6.a)", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr });

    log.warn("rate_limited", { ip: "203.0.113.7" });

    const record = sinks.stderrRecords()[0];
    expect(record?.ip).toBe("203.0.113.7");
    expect(record?.event).toBe("rate_limited");
  });
});

describe("createLogger — level routing & gating", () => {
  it("routes info/debug to stdout and warn/error to stderr (NFR-6.d)", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr, level: "debug" });

    log.debug("listening", { port: 5858 });
    log.info("connect", { boardId: "b" });
    log.warn("origin_rejected", { ip: "x" });
    log.error("upgrade_failed", {});

    expect(sinks.stdoutRecords().map((r) => r.level)).toEqual(["debug", "info"]);
    expect(sinks.stderrRecords().map((r) => r.level)).toEqual(["warn", "error"]);
  });

  it("drops below-threshold levels (debug suppressed at level=info)", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr, level: "info" });

    log.debug("listening", { port: 5858 });
    log.info("connect", { boardId: "b" });

    // debug is below the info threshold -> dropped; info is emitted.
    expect(sinks.stdoutRecords().map((r) => r.event)).toEqual(["connect"]);
  });

  it("defaults to the info level (debug suppressed when no level given)", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr });

    log.debug("listening", {});
    expect(sinks.stdoutLines).toHaveLength(0);
  });
});

describe("createLogger — Error serialization & no secret leakage (NFR-6.e)", () => {
  it("serializes an Error field to its message string (not [object Object], not the stack)", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr });

    log.error("snapshot_save_failed", { boardId: "b", error: new Error("FK violation") });

    const record = sinks.stderrRecords()[0];
    expect(record?.error).toBe("FK violation");
    // The serialized line must round-trip and not embed an object marker.
    expect(sinks.stderrLines[0]).not.toContain("[object Object]");
  });

  it("does NOT leak an Error stack (which could embed secrets like a connection string)", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr });

    const err = new Error("connect ECONNREFUSED");
    log.error("existence_check_failed", { boardId: "b", error: err });

    const line = sinks.stderrLines[0] ?? "";
    // The stack typically contains file paths / "at " frames; the record carries only the message.
    expect(line).not.toContain("at ");
    expect(line).not.toContain(".ts:");
  });

  it("never auto-dumps process.env / secrets — only the explicit fields are logged", () => {
    const sinks = makeSinks();
    const log = createLogger({ stdout: sinks.stdout, stderr: sinks.stderr });

    log.info("connect", { boardId: "b", sessionId: "s" });

    const line = sinks.stdoutLines[0] ?? "";
    expect(line).not.toContain("DATABASE_URL");
    expect(line).not.toContain("postgres://");
    // The record's keys are exactly the framing fields plus the explicit ones — nothing else.
    const record = sinks.stdoutRecords()[0] as Record<string, unknown>;
    expect(Object.keys(record).sort()).toEqual(["boardId", "event", "level", "sessionId", "ts"]);
  });

  it("a sink that throws is swallowed (a logging failure must never crash the long-lived process)", () => {
    const throwingStdout = vi.fn(() => {
      throw new Error("stdout exploded");
    });
    const log = createLogger({ stdout: throwingStdout, stderr: () => {} });

    // The persistence debounce timer and the eviction flush are fire-and-forget; a throw from a log
    // sink must never escape into them. So the logger itself must not propagate the sink's throw.
    expect(() => log.info("connect", { boardId: "b" })).not.toThrow();
    expect(throwingStdout).toHaveBeenCalledTimes(1);
  });
});

describe("createLogger — default sinks", () => {
  it("defaults to process.stdout/stderr when no sinks are injected (no throw on real write)", () => {
    // Smoke: the production constructor (no injected sinks) writes to the real streams. We just prove
    // it doesn't throw and emits a parseable line; assert via a spy so nothing pollutes test output.
    const writeSpy = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      const log = createLogger();
      log.info("listening", { port: 5858 });
      expect(writeSpy).toHaveBeenCalledTimes(1);
      const written = String(writeSpy.mock.calls[0]?.[0] ?? "");
      // One trailing newline (NDJSON) and a parseable body.
      expect(written.endsWith("\n")).toBe(true);
      expect(() => JSON.parse(written.trimEnd())).not.toThrow();
    } finally {
      writeSpy.mockRestore();
    }
  });
});
