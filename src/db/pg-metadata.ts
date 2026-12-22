import { Client, type ClientConfig } from "pg";

import type { DbConnectionSettings, MetadataClient, MetadataQueryResult } from "./types.js";

/**
 * Config for the startup self-check connection.
 * Self-checks need typed values (booleans, numbers), so this config does NOT set RAW_TYPES.
 */
export function buildMetadataClientConfig(
  settings: DbConnectionSettings,
  password: string | undefined,
): ClientConfig {
  const base: ClientConfig = {
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    application_name: "pg-guard-mcp-self-check",
    ssl: settings.ssl === "verify-full" ? { rejectUnauthorized: true } : false,
  };
  return password === undefined ? base : { ...base, password };
}

/** Real pg client for fixed metadata queries only. One connection for the startup checks. */
export class PgMetadataClient implements MetadataClient {
  private readonly client: Client;

  constructor(settings: DbConnectionSettings, password: string | undefined) {
    this.client = new Client(buildMetadataClientConfig(settings, password));
    // A lost connection emits `error` on the client. Without a listener that becomes an
    // uncaught exception; the pending query promise already reports the failure instead.
    this.client.on("error", () => {
      // Handled through the rejected query promise. Do not throw from an event handler.
    });
  }

  async connect(): Promise<void> {
    await this.client.connect();
  }

  async close(): Promise<void> {
    await this.client.end();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<MetadataQueryResult> {
    const result = await this.client.query(sql, [...params]);
    return { rows: result.rows as Record<string, unknown>[] };
  }
}
