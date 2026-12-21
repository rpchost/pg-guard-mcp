/** Shared config fixtures for tests. No real secrets: only secret source names. */

export function fullConfigObject(): Record<string, unknown> {
  return {
    version: 1,
    database: {
      host: "db.example.internal",
      port: 5432,
      database: "appdb",
      user: "mcp_reader",
      passwordEnv: "PG_GUARD_PASSWORD",
      ssl: "verify-full",
    },
    limits: {
      maxRows: 100,
      maxBytes: 65536,
      maxCellChars: 500,
      statementTimeoutMs: 5000,
      requestDeadlineMs: 10000,
      maxQueryChars: 8192,
      maxConcurrent: 4,
    },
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
                email: { class: "masked", mask: "partial", keepLast: 0, keepDomain: true },
                ssn: { class: "denied" },
              },
            },
          },
        },
      },
      extraAllowedFunctions: [],
    },
    audit: {
      path: "./audit/pg-guard-audit.jsonl",
      sqlText: "full",
      keyEnv: "PG_GUARD_AUDIT_KEY",
      auditFailurePolicy: "fail-closed",
      checkpointEvery: 100,
    },
  };
}

export function minimalConfigObject(): Record<string, unknown> {
  return {
    version: 1,
    database: {
      host: "localhost",
      database: "appdb",
      user: "mcp_reader",
    },
    policy: {
      defaultSchema: "public",
      schemas: {
        public: {
          tables: {
            customers: {
              columns: {
                id: { class: "allowed" },
              },
            },
          },
        },
      },
    },
    audit: {
      path: "./audit/audit.jsonl",
    },
  };
}

export const FULL_CONFIG_YAML = `version: 1
database:
  host: db.example.internal
  port: 5432
  database: appdb
  user: mcp_reader
  passwordEnv: PG_GUARD_PASSWORD
  ssl: verify-full
limits:
  maxRows: 50
  maxBytes: 32768
  maxCellChars: 200
  statementTimeoutMs: 3000
  requestDeadlineMs: 8000
  maxQueryChars: 4096
  maxConcurrent: 2
policy:
  defaultSchema: public
  schemas:
    public:
      tables:
        customers:
          description: Customer accounts
          columns:
            id: { class: allowed }
            email: { class: masked, mask: partial, keepDomain: true }
            ssn: { class: denied }
  extraAllowedFunctions: [lower]
audit:
  path: ./audit/pg-guard-audit.jsonl
  sqlText: full
  keyEnv: PG_GUARD_AUDIT_KEY
  auditFailurePolicy: fail-closed
  checkpointEvery: 100
`;
