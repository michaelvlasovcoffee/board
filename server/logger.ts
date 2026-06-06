// T5.3 — the pure, server-only structured logger for the sync server (NFR-6: observability).
//
// The sync server must emit STRUCTURED logs for four named event classes — connect / disconnect /
// persist success+failure / errors — so they are machine-parseable rather than ad-hoc interpolated
// strings. This module emits one newline-delimited JSON (NDJSON) record per call:
//   { ts, level, event, ...fields }
// info/debug go to stdout, warn/error to stderr (so a log pipeline can split signal from noise). The
// sinks are INJECTABLE so the `npm run verify` Vitest lane asserts on captured records, not real
// process output; default sinks write to process.stdout/stderr. Verbosity is gated by SYNC_LOG_LEVEL
// (default `info`). Decisions recorded in docs/decisions/0018-observability.md.
//
// No-secrets policy: a record carries ONLY the explicit fields the caller passes plus the framing
// { ts, level, event }. The logger never auto-dumps process.env, and an Error field is serialized to
// its `message` string only — never its stack (which can embed file paths / connection strings).
//
// SERVER-ONLY: the web app must never import this module (CONVENTIONS §4/§7).

/** Severity levels, ordered low→high so the threshold gate is a simple numeric comparison. */
export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** The value types a structured field may carry — narrow on purpose (no `any`). */
export type LogFieldValue = string | number | boolean | null | undefined | Error;

/** The structured field bag a caller passes alongside an event name. */
export type LogFields = Record<string, LogFieldValue>;

/**
 * A serialized log record as it appears on the wire (post-Error-serialization). Always carries the
 * three framing fields; `event`-specific fields are merged in. Used by tests to type the parsed line.
 */
export interface LogRecord {
  ts: string;
  level: LogLevel;
  event: string;
  [field: string]: string | number | boolean | null;
}

/** The logger surface the sync server / room wiring depend on (one method per level). */
export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

/** A sink receives one already-serialized line (no trailing newline) per emitted record. */
export type LogSink = (line: string) => void;

export interface LoggerOptions {
  /** Where info/debug records go. Defaults to process.stdout. */
  stdout?: LogSink;
  /** Where warn/error records go. Defaults to process.stderr. */
  stderr?: LogSink;
  /** The minimum level to emit; records below it are dropped. Defaults to SYNC_LOG_LEVEL or `info`. */
  level?: LogLevel;
}

/** Coerce an arbitrary string to a known LogLevel, falling back to `info` for anything unrecognized. */
function parseLevel(value: string | undefined): LogLevel {
  if (value === "debug" || value === "info" || value === "warn" || value === "error") {
    return value;
  }
  return "info";
}

/**
 * Serialize one field value to a JSON-safe primitive. Errors become their `message` string ONLY (never
 * the stack, which can embed secrets); `undefined` is dropped by the caller (omitted from the record).
 * Everything else is already a JSON primitive. Typed with `unknown` narrowing — no `any`.
 */
function serializeField(
  value: Exclude<LogFieldValue, undefined>,
): string | number | boolean | null {
  if (value instanceof Error) return value.message;
  return value;
}

/**
 * Build a structured logger. The returned object exposes one method per level; each emits a single
 * NDJSON line `{ ts, level, event, ...fields }` to the level-appropriate sink, after gating on the
 * configured threshold. A throwing sink is swallowed (a logging failure must NEVER escape into the
 * fire-and-forget persistence debounce timer or the eviction flush and crash the long-lived process).
 */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const threshold = LEVEL_ORDER[opts.level ?? parseLevel(process.env.SYNC_LOG_LEVEL)];
  // Default sinks write a trailing newline (NDJSON) to the real streams; injected sinks receive the
  // bare line so tests can JSON.parse it directly.
  const stdout: LogSink = opts.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const stderr: LogSink = opts.stderr ?? ((line) => process.stderr.write(`${line}\n`));

  function emit(level: LogLevel, event: string, fields: LogFields | undefined): void {
    if (LEVEL_ORDER[level] < threshold) return;

    // Build the record framing-first so { ts, level, event } always lead, then merge serialized fields.
    const record: Record<string, string | number | boolean | null> = {
      ts: new Date().toISOString(),
      level,
      event,
    };
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        // Drop undefined fields entirely rather than emitting `"k":null` for a missing optional value.
        if (value === undefined) continue;
        // Never let a caller overwrite the framing fields.
        if (key === "ts" || key === "level" || key === "event") continue;
        record[key] = serializeField(value);
      }
    }

    const line = JSON.stringify(record);
    const sink = level === "warn" || level === "error" ? stderr : stdout;
    try {
      sink(line);
    } catch {
      // A logging failure must never crash the sync process. Swallow it — there is nowhere safe to
      // re-report (the sink itself just failed), and the caller paths are fire-and-forget.
    }
  }

  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}
