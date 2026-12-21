import { configSchema } from "../../src/config/index.js";
import { compilePolicy, type CompiledPolicy } from "../../src/policy/index.js";

/** Policy fixture for validator and catalogue tests. Matches the tables in tests/attacks. */
export function validatorConfigObject(
  extraPublicTables: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: 1,
    database: { host: "localhost", database: "appdb", user: "mcp_reader" },
    policy: {
      defaultSchema: "public",
      schemas: {
        public: {
          tables: {
            customers: {
              description: "Customer accounts",
              columns: {
                id: { class: "allowed" },
                country: { class: "allowed" },
                created_at: { class: "allowed" },
                email: { class: "masked", mask: "partial", keepDomain: true },
                ssn: { class: "denied" },
                meta: { class: "allowed" },
              },
            },
            orders: {
              columns: {
                id: { class: "allowed" },
                customer_id: { class: "allowed" },
                total: { class: "allowed" },
              },
            },
            products: {
              columns: {
                id: { class: "allowed" },
                name: { class: "allowed" },
                price: { class: "allowed" },
              },
            },
            line_items: {
              columns: {
                id: { class: "allowed" },
                order_id: { class: "allowed" },
                quantity: { class: "allowed" },
              },
            },
            ...extraPublicTables,
          },
        },
        sales: {
          tables: {
            regions: {
              columns: {
                id: { class: "allowed" },
                code: { class: "allowed" },
              },
            },
          },
        },
      },
      extraAllowedFunctions: [],
    },
    audit: { path: "./audit.jsonl" },
  };
}

export function validatorPolicy(): CompiledPolicy {
  const result = configSchema.safeParse(validatorConfigObject());
  if (!result.success) throw new Error("validator fixture config is invalid");
  return compilePolicy(result.data);
}
