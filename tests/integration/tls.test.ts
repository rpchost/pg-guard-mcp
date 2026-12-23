import { readFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import {
  TLSSocket,
  createSecureContext,
  getCACertificates,
  setDefaultCACertificates,
} from "node:tls";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { configSchema } from "../../src/config/index.js";
import { executeQuery, PgSession, type QueryExecutionOutcome } from "../../src/db/index.js";
import { compilePolicy, type CompiledPolicy } from "../../src/policy/index.js";
import { validatorConfigObject } from "../support/validator-fixtures.js";
import {
  ADMIN_PASSWORD,
  ADMIN_USER,
  DB_NAME,
  adminSettings,
  startPostgres,
} from "./support/database.js";

/**
 * V6: `database.ssl: "verify-full"` must check the certificate chain and the host name.
 *
 * The test puts a TLS proxy in front of a real PostgreSQL 18 container. The proxy speaks the
 * PostgreSQL SSLRequest handshake (one byte reply: 'S'), then terminates TLS with a certificate
 * from `tests/integration/fixtures/tls/` (regenerate them with `scripts/gen-test-certs.sh`), and
 * forwards the decrypted bytes to PostgreSQL.
 *
 * The config schema has no CA option, so the test CA is trusted through the Node default store
 * (`tls.setDefaultCACertificates`). That is the same store `rejectUnauthorized: true` uses when
 * `ca` is not set, which is exactly what `buildClientConfig` does for `verify-full`.
 */

const TLS_DIR = resolve(import.meta.dirname, "fixtures/tls");

let container: StartedPostgreSqlContainer;
let originalCaCertificates: string[] = [];

interface Proxy {
  readonly port: number;
  close(): Promise<void>;
}

/** A PostgreSQL-aware TLS terminator in front of the container. */
async function startProxy(
  certName: string,
  upstream: { host: string; port: number },
): Promise<Proxy> {
  const [key, cert] = await Promise.all([
    readFile(join(TLS_DIR, `${certName}.key`), "utf8"),
    readFile(join(TLS_DIR, `${certName}.pem`), "utf8"),
  ]);
  const secureContext = createSecureContext({ key, cert });
  const sockets = new Set<Socket>();

  const server = createServer((rawSocket) => {
    sockets.add(rawSocket);
    rawSocket.on("error", () => undefined);

    // PostgreSQL SSLRequest is 8 bytes. Reply 'S' to accept TLS, then upgrade.
    let buffer = Buffer.alloc(0);
    const onFirstData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 8) return;
      rawSocket.removeListener("data", onFirstData);
      rawSocket.write("S");

      const tlsSocket = new TLSSocket(rawSocket, { isServer: true, secureContext });
      sockets.add(tlsSocket);
      tlsSocket.on("error", () => {
        rawSocket.destroy();
      });
      tlsSocket.on("secure", () => {
        const upstreamSocket = connect({ host: upstream.host, port: upstream.port });
        sockets.add(upstreamSocket);
        upstreamSocket.on("error", () => {
          tlsSocket.destroy();
        });
        tlsSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(tlsSocket);
      });
      tlsSocket.resume();
    };
    rawSocket.on("data", onFirstData);
    rawSocket.on("close", () => {
      sockets.delete(rawSocket);
    });
  });

  await new Promise<void>((ready) => {
    server.listen(0, "127.0.0.1", ready);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("TLS proxy did not get a TCP port");
  }

  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((closed) => {
        server.close(() => {
          closed();
        });
      });
    },
  };
}

/** Policy for the TLS proxy, built through the real config schema and policy compiler. */
function verifyFullPolicy(port: number): CompiledPolicy {
  const raw = validatorConfigObject();
  raw.database = {
    host: "127.0.0.1",
    port,
    database: DB_NAME,
    user: ADMIN_USER,
    ssl: "verify-full",
  };
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new Error("TLS test config is invalid");
  return compilePolicy(parsed.data);
}

function expectSafeRefusal(outcome: QueryExecutionOutcome): void {
  expect(outcome.ok).toBe(false);
  if (outcome.ok) return;
  // No driver or certificate text reaches the caller.
  expect(outcome.message).not.toMatch(/certificate|SSL|TLS|altnames/i);
  expect(outcome.message).not.toContain("wrong.example");
}

describe("TLS verify-full (V6) with a test CA", () => {
  beforeAll(async () => {
    container = await startPostgres(18);
    const ca = await readFile(join(TLS_DIR, "ca.pem"), "utf8");
    originalCaCertificates = getCACertificates("default");
    setDefaultCACertificates([...originalCaCertificates, ca]);
  });

  afterAll(async () => {
    setDefaultCACertificates(originalCaCertificates);
    await container.stop();
  });

  it("refuses a server certificate that no trusted CA signed", async () => {
    const upstream = adminSettings(container);
    const proxy = await startProxy("self-signed", { host: upstream.host, port: upstream.port });
    try {
      const session = new PgSession(
        {
          host: "127.0.0.1",
          port: proxy.port,
          database: DB_NAME,
          user: ADMIN_USER,
          ssl: "verify-full",
        },
        ADMIN_PASSWORD,
      );
      let connectError: unknown;
      try {
        await session.connect();
      } catch (error) {
        connectError = error;
      }
      expect(connectError).toBeInstanceOf(Error);
      const connectCode = (connectError as { code: unknown }).code;
      // The failure must come from TLS verification, not from PostgreSQL or the network.
      expect(connectCode).toBe("DEPTH_ZERO_SELF_SIGNED_CERT");
      session.destroy();

      const outcome = await executeQuery(
        "SELECT 1 AS one",
        verifyFullPolicy(proxy.port),
        ADMIN_PASSWORD,
      );
      expectSafeRefusal(outcome);
    } finally {
      await proxy.close();
    }
  });

  it("refuses a trusted certificate for another host name", async () => {
    const upstream = adminSettings(container);
    const proxy = await startProxy("wrong-host", { host: upstream.host, port: upstream.port });
    try {
      const session = new PgSession(
        {
          host: "127.0.0.1",
          port: proxy.port,
          database: DB_NAME,
          user: ADMIN_USER,
          ssl: "verify-full",
        },
        ADMIN_PASSWORD,
      );
      let connectError: unknown;
      try {
        await session.connect();
      } catch (error) {
        connectError = error;
      }
      expect(connectError).toBeInstanceOf(Error);
      const connectCode = (connectError as { code: unknown }).code;
      // The failure must come from TLS verification, not from PostgreSQL or the network.
      expect(connectCode).toBe("ERR_TLS_CERT_ALTNAME_INVALID");
      session.destroy();

      const outcome = await executeQuery(
        "SELECT 1 AS one",
        verifyFullPolicy(proxy.port),
        ADMIN_PASSWORD,
      );
      expectSafeRefusal(outcome);
    } finally {
      await proxy.close();
    }
  });

  it("accepts the certificate when the CA is trusted and the host name matches", async () => {
    const upstream = adminSettings(container);
    const proxy = await startProxy("server", { host: upstream.host, port: upstream.port });
    try {
      const outcome = await executeQuery(
        "SELECT 1 AS one",
        verifyFullPolicy(proxy.port),
        ADMIN_PASSWORD,
      );
      if (!outcome.ok) throw new Error(`expected success, got ${outcome.code}`);
      expect(outcome.rows).toEqual([["1"]]);
    } finally {
      await proxy.close();
    }
  });
});
