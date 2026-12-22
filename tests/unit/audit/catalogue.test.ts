import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { verifyAudit } from "../../../src/audit/index.js";
import {
  applyTampers,
  AUDIT_KEY,
  buildScenario,
  type AuditScenarioName,
  type TamperOp,
} from "../../support/audit-catalogue.js";

interface AuditCase {
  name: string;
  scenario: AuditScenarioName;
  tamper: TamperOp[];
  verifyKey?: "correct" | "wrong" | "none";
  externalCheckpoint?: boolean;
  expectOk: boolean;
  expectBadIndex?: number;
  why: string;
}

const casesDir = resolve(import.meta.dirname, "../../attacks/audit");

function loadCases(): AuditCase[] {
  const files = readdirSync(casesDir)
    .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
    .sort();
  const cases: AuditCase[] = [];
  for (const file of files) {
    const parsed = parseYaml(readFileSync(join(casesDir, file), "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new Error(`${file} must contain a list of cases`);
    for (const item of parsed as AuditCase[]) {
      cases.push(item);
    }
  }
  return cases;
}

const cases = loadCases();

describe("audit attack catalogue", () => {
  it("has valid, unique cases", () => {
    expect(cases.length).toBeGreaterThan(10);
    const names = new Set<string>();
    for (const item of cases) {
      expect(item.name, "name").toBeTruthy();
      expect(names.has(item.name), `duplicate name ${item.name}`).toBe(false);
      names.add(item.name);
      expect(Array.isArray(item.tamper), `tamper of ${item.name}`).toBe(true);
      expect(typeof item.expectOk, `expectOk of ${item.name}`).toBe("boolean");
      expect(item.why.length, `why of ${item.name}`).toBeGreaterThan(5);
      if (!item.expectOk) {
        expect(item.expectBadIndex, `bad index of ${item.name}`).toBeGreaterThan(0);
      }
    }
  });

  for (const item of cases) {
    it(`${item.expectOk ? "pass" : "detect"}: ${item.name}`, async () => {
      const built = await buildScenario(item.scenario);
      applyTampers(built.lines, item.tamper, built.foreignLines);
      let keyOption: { key?: string } = { key: AUDIT_KEY };
      if (item.verifyKey === "wrong") keyOption = { key: "wrong-key" };
      if (item.verifyKey === "none") keyOption = {};
      const checkpointOption =
        item.externalCheckpoint === true && built.checkpoint !== undefined
          ? { expectedCheckpoint: built.checkpoint }
          : {};
      const result = verifyAudit(built.lines.join(""), { ...keyOption, ...checkpointOption });
      expect(result.ok).toBe(item.expectOk);
      if (!result.ok) {
        expect(result.index, `${item.name}: ${result.reason}`).toBe(item.expectBadIndex);
      }
    });
  }
});
