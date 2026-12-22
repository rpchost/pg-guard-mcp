import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { executeQuery } from "../../../src/db/index.js";
import type { CompiledPolicy } from "../../../src/policy/index.js";
import { validatorPolicy } from "../../support/validator-fixtures.js";

/** A TCP server that accepts connections and never sends a byte: a hanging PostgreSQL handshake. */
async function startSilentServer(): Promise<{
  server: Server;
  sockets: Socket[];
  port: number;
}> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    openSockets.push(socket);
    socket.on("error", () => {
      // The client destroys the socket on purpose.
    });
    // Keep reading, so a FIN from the client is seen and the server socket closes.
    socket.resume();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return { server, sockets, port: address.port };
}

function waitForClose(socket: Socket, timeoutMs: number): Promise<boolean> {
  if (socket.destroyed) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

const servers: Server[] = [];
const openSockets: Socket[] = [];

afterEach(async () => {
  while (openSockets.length > 0) {
    openSockets.pop()?.destroy();
  }
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  }
});

describe("PgSession (real socket, no PostgreSQL)", () => {
  it("cancels a hanging connect at the Node deadline and closes the socket", async () => {
    const { server, sockets, port } = await startSilentServer();
    servers.push(server);
    const base = validatorPolicy();
    const policy: CompiledPolicy = {
      ...base,
      database: { ...base.database, host: "127.0.0.1", port, ssl: "insecure" },
      limits: { ...base.limits, statementTimeoutMs: 100, requestDeadlineMs: 150 },
    };

    const started = Date.now();
    const outcome = await executeQuery("SELECT id FROM customers", policy, undefined);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe("QUERY_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(sockets.length).toBe(1);
    const socket = sockets[0];
    expect(socket).toBeDefined();
    if (socket !== undefined) {
      expect(await waitForClose(socket, 2000)).toBe(true);
    }
  });
});
