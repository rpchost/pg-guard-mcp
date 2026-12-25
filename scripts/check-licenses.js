#!/usr/bin/env node
/**
 * Fail when any installed dependency uses a license outside the allowlist.
 * Run `pnpm run check:licenses`; CI and the release workflow run it.
 *
 * The list comes from `pnpm licenses list --json` (runtime and dev dependencies).
 * The allowlist holds permissive licenses plus two licenses that only appear in dev tools:
 * - MPL-2.0: lightningcss (through vite and vitest), file-level copyleft, tests only.
 * - CC-BY-4.0: caniuse-lite data (through browserslist), attribution required.
 */
import { spawnSync } from "node:child_process";

const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "ISC",
  "MIT",
  "MPL-2.0",
  "Unlicense",
]);

function listLicenses() {
  const execPath = process.env.npm_execpath;
  const args = ["licenses", "list", "--json"];
  let command = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  if (execPath !== undefined) {
    // pnpm is a JavaScript file on npm installs and a native .exe on Windows installs.
    if (/\.[cm]?js$/.test(execPath)) {
      command = process.execPath;
      args.unshift(execPath);
    } else {
      command = execPath;
    }
  }
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`pnpm licenses list failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

const byLicense = JSON.parse(listLicenses());
const denied = [];
let total = 0;
for (const [license, packages] of Object.entries(byLicense)) {
  total += packages.length;
  if (ALLOWED.has(license)) continue;
  for (const pkg of packages) {
    const versions = Array.isArray(pkg.versions) ? pkg.versions.join(", ") : "unknown";
    denied.push(`${pkg.name}@${versions} (${license})`);
  }
}

if (denied.length > 0) {
  process.stderr.write(
    `License check failed: ${String(denied.length)} package(s) outside the allowlist:\n`,
  );
  for (const item of denied) process.stderr.write(`  ${item}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    `Licenses OK: ${String(total)} packages, ${String(Object.keys(byLicense).length)} license types\n`,
  );
}
