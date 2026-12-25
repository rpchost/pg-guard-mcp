import pino from "pino";

export type LogLevel = "debug" | "info" | "warn" | "error";

/** Structured fields for one log line. Never pass secrets, SQL text or result data. */
export type LogFields = Readonly<Record<string, unknown>>;

/**
 * Logger contract. The logger is injected (source plan section 9.1), never a global.
 * Messages must be constant or safe text: pino redaction applies to fields only.
 */
export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

/** Destination for log lines. `process.stderr` in the server; a capture stream in tests. */
export interface LogStream {
  write(text: string): void;
}

interface ErrorEventStream {
  on(event: "error", listener: (error: unknown) => void): unknown;
}

function isErrorEventStream(stream: LogStream): stream is LogStream & ErrorEventStream {
  return typeof (stream as Partial<ErrorEventStream>).on === "function";
}

/**
 * Swallow late stream errors (for example EPIPE from a closed stderr pipe) so a
 * log line cannot crash the server. Test streams without `on` need no listener.
 */
function guardStreamErrors(stream: LogStream): void {
  if (!isErrorEventStream(stream)) return;
  try {
    stream.on("error", () => undefined);
  } catch {
    // A stream that refuses listeners is still used through write().
  }
}

export const LOG_SERVICE = "pg-guard-mcp";
export const REDACTED = "[REDACTED]";

/**
 * Field names redacted as a safety net. Callers must still never pass secrets,
 * SQL text or result rows to the logger (source plan section 8 and A09).
 */
export const REDACT_PATHS: readonly string[] = Object.freeze([
  "password",
  "secret",
  "token",
  "auditKey",
  "key",
  "authorization",
  "connectionString",
  "*.password",
  "*.secret",
  "*.token",
  "*.auditKey",
  "*.key",
  "*.authorization",
  "*.connectionString",
]);

/** A logger that writes nothing. Used where no logger is supplied. */
export function createNoopLogger(): Logger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

export interface LoggerOptions {
  /** Minimum level to write. Default: "info". */
  readonly level?: LogLevel;
  /** Destination for JSON lines. Default: process.stderr (stdout is protocol-only). */
  readonly stream?: LogStream;
  /** Clock seam for tests. Default: Date.now. */
  readonly now?: () => number;
}

/**
 * Build a pino logger that writes one JSON line per call to stderr.
 * Redaction is a second line for secret fields. A log call never throws: if pino
 * or the stream fails, the line is dropped and the server keeps running.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const stream = options.stream ?? process.stderr;
  const now = options.now ?? Date.now;
  let raw: ReturnType<typeof pino>;
  try {
    raw = pino(
      {
        level: options.level ?? "info",
        base: { service: LOG_SERVICE },
        timestamp: () => `,"time":"${new Date(now()).toISOString()}"`,
        redact: { paths: [...REDACT_PATHS], censor: REDACTED },
        safe: true,
      },
      stream,
    );
  } catch {
    // A broken logger must not crash the server (source plan A09).
    return createNoopLogger();
  }
  guardStreamErrors(stream);
  const emit = (level: LogLevel, message: string, fields?: LogFields): void => {
    try {
      const payload: LogFields = fields ?? {};
      if (level === "debug") raw.debug(payload, message);
      else if (level === "info") raw.info(payload, message);
      else if (level === "warn") raw.warn(payload, message);
      else raw.error(payload, message);
    } catch {
      // A log line must never crash the server (source plan A09).
    }
  };
  return {
    debug: (message, fields) => {
      emit("debug", message, fields);
    },
    info: (message, fields) => {
      emit("info", message, fields);
    },
    warn: (message, fields) => {
      emit("warn", message, fields);
    },
    error: (message, fields) => {
      emit("error", message, fields);
    },
  };
}
