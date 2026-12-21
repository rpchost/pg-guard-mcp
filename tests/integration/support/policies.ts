import { configSchema } from "../../../src/config/index.js";
import { compilePolicy, type CompiledPolicy } from "../../../src/policy/index.js";
import { validatorConfigObject } from "../../support/validator-fixtures.js";
import { DB_NAME, READER_ROLE } from "./database.js";

/** Policy fixture for a real PostgreSQL container, with the reader role and database name. */
export function integrationPolicy(extraPublicTables: Record<string, unknown> = {}): CompiledPolicy {
  const raw = validatorConfigObject(extraPublicTables);
  const database = raw.database as Record<string, unknown>;
  database.database = DB_NAME;
  database.user = READER_ROLE;
  // The test containers serve plain TCP, so the policy opts out of TLS explicitly.
  database.ssl = "insecure";
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new Error("integration policy config is invalid");
  return compilePolicy(parsed.data);
}
