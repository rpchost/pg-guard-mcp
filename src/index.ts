#!/usr/bin/env node
import { main } from "./cli/main.js";

/**
 * Fail closed (source plan L5): an unhandled error or rejection terminates the process.
 * A server that keeps running after an unexpected error could answer with unchecked state.
 */
function fatal(): void {
  process.stderr.write("pg-guard-mcp: fatal error, exiting\n");
  process.exit(1);
}

process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

process.exitCode = await main(process.argv.slice(2));
