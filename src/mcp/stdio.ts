import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createMcpServer } from "./server.js";
import type { ServerDeps } from "./types.js";

export interface StdioServeOptions {
  /** Receives transport or protocol errors for stderr. Never changes what is written to stdout. */
  readonly onError?: (text: string) => void;
  /** `legacy: "reject"` refuses 2025-era clients. Default: serve both eras. */
  readonly legacy?: "serve" | "reject";
}

/**
 * Serve the MCP tools over stdio (v0.1 transport).
 * stdout belongs to the protocol; the SDK's server/discover and tools/* handlers come
 * from the same factory. The runtime is shared by every connection of this process.
 */
export function serveOnStdio(
  deps: ServerDeps,
  options: StdioServeOptions = {},
): ReturnType<typeof serveStdio> {
  const onError =
    options.onError ??
    ((text: string) => {
      process.stderr.write(text);
    });
  return serveStdio(() => createMcpServer(deps), {
    onerror: (error) => {
      onError(`pg-guard-mcp: mcp error: ${error.message}\n`);
    },
    ...(options.legacy !== undefined ? { legacy: options.legacy } : {}),
  });
}
