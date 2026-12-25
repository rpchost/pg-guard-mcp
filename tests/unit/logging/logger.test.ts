import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLogger,
  createNoopLogger,
  LOG_SERVICE,
  REDACT_PATHS,
  REDACTED,
} from "../../../src/logging/index.js";
import { MemoryLogStream } from "../../support/log-capture.js";

const FIXED_TIME = 1_700_000_000_000;
const FIXED_ISO = "2023-11-14T22:13:20.000Z";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("pino logger", () => {
  it("writes one JSON line per call with service, level, time and fields", () => {
    const stream = new MemoryLogStream();
    const logger = createLogger({ stream, now: () => FIXED_TIME });
    logger.info("hello", { traceId: "t1", reasonCode: "STAR_NOT_ALLOWED" });
    logger.warn("careful");
    logger.error("failed", { tool: "query" });
    logger.debug("hidden");

    const records = stream.records();
    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({
      service: LOG_SERVICE,
      level: 30,
      time: FIXED_ISO,
      msg: "hello",
      traceId: "t1",
      reasonCode: "STAR_NOT_ALLOWED",
    });
    expect(records[1]).toMatchObject({ level: 40, msg: "careful" });
    expect(records[2]).toMatchObject({ level: 50, tool: "query" });
  });

  it("can write debug lines when the level allows it", () => {
    const stream = new MemoryLogStream();
    const logger = createLogger({ stream, level: "debug", now: () => FIXED_TIME });
    logger.debug("detail", { traceId: "t1" });
    expect(stream.records()[0]).toMatchObject({ level: 20, msg: "detail", traceId: "t1" });
  });

  it("writes to stderr by default, never stdout", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const logger = createLogger({ now: () => FIXED_TIME });
    logger.info("default stream");

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]?.[0])).toContain("default stream");
    expect(stdout).not.toHaveBeenCalled();
  });

  it("redacts secret fields at the top level and one level deep", () => {
    const stream = new MemoryLogStream();
    const logger = createLogger({ stream, now: () => FIXED_TIME });
    const secrets = {
      password: "pw-secret",
      secret: "plain-secret",
      token: "token-secret",
      auditKey: "audit-secret",
      key: "key-secret",
      authorization: "Bearer auth-secret",
      connectionString: "postgres://user:conn-secret@host/db",
    };
    logger.error("bad", { ...secrets, nested: { ...secrets } });

    const raw = stream.lines.join("");
    for (const value of Object.values(secrets)) {
      expect(raw).not.toContain(value);
    }
    expect(stream.records()[0]).toMatchObject({
      password: REDACTED,
      secret: REDACTED,
      token: REDACTED,
      auditKey: REDACTED,
      key: REDACTED,
      authorization: REDACTED,
      connectionString: REDACTED,
      nested: {
        password: REDACTED,
        secret: REDACTED,
        token: REDACTED,
        auditKey: REDACTED,
        key: REDACTED,
        authorization: REDACTED,
        connectionString: REDACTED,
      },
    });
    expect(REDACT_PATHS.length).toBeGreaterThan(0);
  });

  it("drops a log line instead of throwing when the stream fails", () => {
    const stream = new MemoryLogStream();
    stream.fail = true;
    const logger = createLogger({ stream, now: () => FIXED_TIME });
    expect(() => {
      logger.debug("d");
      logger.info("i");
      logger.warn("w");
      logger.error("e", { reasonCode: "INTERNAL" });
    }).not.toThrow();
  });

  it("handles circular fields and a broken clock without throwing", () => {
    const stream = new MemoryLogStream();
    const logger = createLogger({ stream, now: () => FIXED_TIME });
    const circular: Record<string, unknown> = { value: 1 };
    circular.self = circular;
    expect(() => {
      logger.info("circular", { circular });
    }).not.toThrow();
    expect(stream.records()[0]?.msg).toBe("circular");

    const broken = createLogger({ stream, now: () => Number.NaN });
    expect(() => {
      broken.error("broken clock");
    }).not.toThrow();
  });

  it("listens for late stream errors so a broken stderr pipe cannot crash the process", () => {
    const chunks: string[] = [];
    const listeners: ((error: unknown) => void)[] = [];
    const stream = {
      write(text: string) {
        chunks.push(text);
      },
      on(event: string, listener: (error: unknown) => void) {
        if (event === "error") listeners.push(listener);
      },
    };
    const logger = createLogger({ stream, now: () => FIXED_TIME });
    expect(listeners).toHaveLength(1);
    expect(() => {
      listeners[0]?.(new Error("EPIPE"));
    }).not.toThrow();
    logger.info("still works");
    expect(chunks).toHaveLength(1);
  });

  it("keeps working when a stream refuses the error listener", () => {
    const chunks: string[] = [];
    const stream = {
      write(text: string) {
        chunks.push(text);
      },
      on() {
        throw new Error("listeners not supported");
      },
    };
    const logger = createLogger({ stream, now: () => FIXED_TIME });
    logger.info("ok");
    expect(chunks).toHaveLength(1);
  });

  it("falls back to a noop logger when pino cannot be created", () => {
    const stream = new MemoryLogStream();
    // An invalid level makes the pino factory throw; createLogger must fail safe.
    const logger = createLogger({
      stream,
      level: "bogus" as unknown as "info",
    });
    expect(() => {
      logger.info("nothing");
    }).not.toThrow();
    expect(stream.lines).toEqual([]);
  });

  it("noop logger writes nothing and does not throw", () => {
    const noop = createNoopLogger();
    expect(() => {
      noop.debug("d");
      noop.info("i");
      noop.warn("w");
      noop.error("e");
    }).not.toThrow();
  });
});
