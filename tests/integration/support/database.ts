import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";

import type { DbConnectionSettings } from "../../../src/db/index.js";

export const PG_MAJORS = [16, 17, 18] as const;
export type PgMajor = (typeof PG_MAJORS)[number];

export const DB_NAME = "appdb";
export const ADMIN_USER = "postgres";
export const ADMIN_PASSWORD = "postgres";
export const READER_ROLE = "mcp_reader";
export const READER_PASSWORD = "reader-password";

export const POSTGRES_IMAGE_PREFIX = "postgres";

export async function startPostgres(major: PgMajor): Promise<StartedPostgreSqlContainer> {
  return new PostgreSqlContainer(`${POSTGRES_IMAGE_PREFIX}:${String(major)}-alpine`)
    .withDatabase(DB_NAME)
    .withUsername(ADMIN_USER)
    .withPassword(ADMIN_PASSWORD)
    .start();
}

export function adminSettings(container: StartedPostgreSqlContainer): DbConnectionSettings {
  return {
    host: container.getHost(),
    port: container.getMappedPort(5432),
    database: DB_NAME,
    user: ADMIN_USER,
    ssl: "insecure",
  };
}

/** Open one short-lived client, run the callback, always close. */
export async function withClient<T>(
  settings: DbConnectionSettings,
  password: string | undefined,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    ssl: settings.ssl === "verify-full" ? { rejectUnauthorized: true } : false,
    password,
  });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

export async function adminSql(container: StartedPostgreSqlContainer, sql: string): Promise<void> {
  await withClient(adminSettings(container), ADMIN_PASSWORD, async (client) => {
    await client.query(sql);
  });
}

export async function adminRows(
  container: StartedPostgreSqlContainer,
  sql: string,
): Promise<Record<string, unknown>[]> {
  return withClient(adminSettings(container), ADMIN_PASSWORD, async (client) => {
    const result = await client.query(sql);
    return result.rows as Record<string, unknown>[];
  });
}

/** Tables that match the validator fixture policy. */
export const FIXTURE_SCHEMA = `
CREATE TABLE public.customers (
  id integer PRIMARY KEY,
  country text,
  created_at timestamptz,
  email text,
  ssn text,
  meta jsonb
);
CREATE TABLE public.orders (id integer PRIMARY KEY, customer_id integer, total numeric);
CREATE TABLE public.products (id integer PRIMARY KEY, name text, price numeric);
CREATE TABLE public.line_items (id integer PRIMARY KEY, order_id integer, quantity integer);
CREATE SCHEMA sales;
CREATE TABLE sales.regions (id integer PRIMARY KEY, code text);
INSERT INTO public.customers (id, country, created_at, email, ssn, meta) VALUES
  (1, 'NL', '2024-01-01T00:00:00Z', 'a@example.com', '111', '{"a": 1}'),
  (2, 'DE', '2024-01-02T00:00:00Z', 'b@example.com', '222', '{"a": 2}'),
  (3, 'FR', '2024-01-03T00:00:00Z', 'c@example.com', '333', '{"a": 3}'),
  (4, 'US', '2024-01-04T00:00:00Z', 'd@example.com', '444', '{"a": 4}'),
  (5, 'BE', '2024-01-05T00:00:00Z', 'e@example.com', '555', '{"a": 5}');
INSERT INTO public.orders (id, customer_id, total) VALUES (1, 1, 10.5), (2, 2, 20);
INSERT INTO public.products (id, name, price) VALUES (1, 'p', 1.0), (2, 'q', 2.0);
INSERT INTO public.line_items (id, order_id, quantity) VALUES (1, 1, 2), (2, 2, 3);
INSERT INTO sales.regions (id, code) VALUES (1, 'north'), (2, 'south');
`;
