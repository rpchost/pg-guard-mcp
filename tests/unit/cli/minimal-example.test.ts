import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { main } from "../../../src/cli/main.js";

it("checks the shipped minimal example as one allowed, masked and denied column", async () => {
  const example = fileURLToPath(new URL("../../../examples/minimal.config.yaml", import.meta.url));
  const out: string[] = [];
  const err: string[] = [];
  const result = await main(["config", "check", example], {
    env: {
      PG_GUARD_PASSWORD: "fictional-password",
      PG_GUARD_AUDIT_KEY: "fictional-audit-key",
    },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  });

  expect(result).toBe(0);
  expect(err).toEqual([]);
  const report = out.join("");
  expect(report).toContain("1 schema(s), 1 table(s), 3 column(s) (1 allowed, 1 masked, 1 denied)");
  expect(report).toContain("ssl: verify-full");
  expect(report).toContain("sqlText=hash-only, failurePolicy=fail-closed");
  expect(report).toContain("key=env");
  expect(report).not.toContain("fictional-password");
  expect(report).not.toContain("fictional-audit-key");
});
