import type { Runtime } from "../pipeline/index.js";

/** What the MCP tools need from the runtime. Kept in its own file to avoid an import cycle. */
export type ServerDeps = Pick<
  Runtime,
  "policy" | "audit" | "lookup" | "columns" | "slots" | "execute" | "logger" | "newTraceId"
>;
