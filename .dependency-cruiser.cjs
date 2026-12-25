/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      comment: "Circular imports make the code hard to test and change.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "only-db-imports-pg",
      comment: "Only src/db may import pg or pg-cursor (source plan section 9.1).",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/db/" },
      to: { path: "^(node_modules/)?(pg|pg-cursor)(/|$)" },
    },
    {
      name: "only-logging-imports-pino",
      comment: "Only src/logging may import pino (source plan section 5 and 9.1).",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/logging/" },
      to: { path: "^(node_modules/)?pino(/|$)" },
    },
    {
      name: "only-mcp-imports-sdk",
      comment: "Only src/mcp may import the MCP SDK (source plan section 9.1).",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/mcp/" },
      to: { path: "^(node_modules/)?@modelcontextprotocol/" },
    },
    {
      name: "only-audit-and-loader-use-fs",
      comment:
        "Only src/audit (writes the audit log) and src/loader (reads config and secret files) may import node:fs.",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/(audit|loader)/" },
      to: { path: "^(node:)?fs(/|$)" },
    },
    {
      name: "pure-modules-no-io",
      comment:
        "config, policy, sql/validator, masking and sanitize are pure: no filesystem, network, database, SDK, logger or impure project modules.",
      severity: "error",
      from: { path: "^src/(config|policy|sql/validator|masking|sanitize)/" },
      to: {
        path: "^(node:)?(fs|net|http|https|tls|dns|child_process|worker_threads)(/|$)|^(node_modules/)?(pg|pg-cursor|@modelcontextprotocol|pino)(/|$)|^src/(db|audit|mcp|cli|logging|loader)/",
      },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
    },
  },
};
