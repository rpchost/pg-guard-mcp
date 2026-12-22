import { Client, type ClientConfig, type CustomTypesConfig, type QueryConfig } from "pg";
import Cursor from "pg-cursor";

import type { DbConnectionSettings, DbSession, DbSessionFactory, FetchedRows } from "./types.js";

/** Raw text parser: the driver must never turn JSON, dates or arrays into JS objects. */
export const RAW_TYPES: CustomTypesConfig = Object.freeze({
  getTypeParser: () => (value: string) => value,
});

/** Build the pg client config. SSL verify-full is the default; insecure is explicit. */
export function buildClientConfig(
  settings: DbConnectionSettings,
  password: string | undefined,
): ClientConfig {
  const base: ClientConfig = {
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    application_name: "pg-guard-mcp",
    types: RAW_TYPES,
    ssl: settings.ssl === "verify-full" ? { rejectUnauthorized: true } : false,
  };
  return password === undefined ? base : { ...base, password };
}

/** Real pg adapter. One instance is one short-lived connection for one request. */
export class PgSession implements DbSession {
  private readonly client: Client;
  private connected = false;

  constructor(settings: DbConnectionSettings, password: string | undefined) {
    this.client = new Client(buildClientConfig(settings, password));
    // A destroyed socket or a lost server emits `error` on the client. Without a listener this
    // becomes an uncaught exception; the query promise already reports the failure instead.
    this.client.on("error", () => {
      // Handled through the rejected query promise. Do not throw from an event handler.
    });
  }

  async connect(): Promise<void> {
    await this.client.connect();
    this.connected = true;
  }

  async execute(sql: string): Promise<void> {
    // Force the extended protocol, which accepts one statement per message (V4).
    // `query(sql)` and `query(sql, [])` both use the simple protocol and run `SELECT 1; SELECT 2`.
    // `queryMode` is a real pg option but is missing from the @types/pg definitions.
    const config = { text: sql, queryMode: "extended" } as unknown as QueryConfig;
    await this.client.query(config);
  }

  onBytesReceived(listener: (totalBytes: number) => void): void {
    let total = 0;
    this.client.connection.stream.on("data", (chunk: Buffer | string) => {
      total += Buffer.byteLength(chunk);
      listener(total);
    });
  }

  async fetchRows(sql: string, maxRows: number): Promise<FetchedRows> {
    const cursor = this.client.query(new Cursor(sql, [], { rowMode: "array", types: RAW_TYPES }));
    try {
      const batch = await new Promise<FetchedRows>((resolve, reject) => {
        cursor.read(maxRows, (error, rows, result) => {
          if (error) {
            reject(error);
            return;
          }
          resolve({
            rows: rows as (string | null)[][],
            columns: result.fields.map((field) => field.name),
            fields: result.fields.map((field) => ({
              name: field.name,
              tableId: field.tableID,
              columnId: field.columnID,
            })),
          });
        });
      });
      return batch;
    } finally {
      try {
        await cursor.close();
      } catch {
        // A destroyed connection closes the portal already.
      }
    }
  }

  async rollback(): Promise<void> {
    if (!this.connected) return;
    await this.client.query("ROLLBACK");
  }

  async close(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    await this.client.end();
  }

  destroy(): void {
    // Also destroy the socket while a connect is still in progress: the deadline timer
    // must cancel a hanging TCP or TLS handshake, not only a running query.
    try {
      this.client.connection.stream.destroy();
    } catch {
      // Destroying an already closed socket must not throw from a timer callback.
    }
  }
}

export class PgSessionFactory implements DbSessionFactory {
  create(settings: DbConnectionSettings, password: string | undefined): DbSession {
    return new PgSession(settings, password);
  }
}
