import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools.js";
import type { ServerDeps } from "./types.js";

/** Static server identity. Keep in step with package.json version. */
export const SERVER_INFO = { name: "pg-guard-mcp", version: "0.1.0" } as const;

/** tools/list is static for the process lifetime and depends on the connected user's policy. */
export const TOOLS_LIST_CACHE_HINT = { ttlMs: 60_000, cacheScope: "private" } as const;

/**
 * Build one MCP server instance with the three read-only tools (source plan section 6).
 * The same factory is used for every connection; the runtime (policy, audit writer,
 * concurrency slots) is shared because v0.1 is one process with one audit chain.
 */
export function createMcpServer(deps: ServerDeps): McpServer {
  const server = new McpServer(
    { ...SERVER_INFO },
    { cacheHints: { "tools/list": { ...TOOLS_LIST_CACHE_HINT } } },
  );
  registerTools(server, deps);
  return server;
}
