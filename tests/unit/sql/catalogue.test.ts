import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { REASON_CODES, validateSql, type ReasonCode } from "../../../src/sql/validator/index.js";
import { validatorPolicy } from "../../support/validator-fixtures.js";

interface AttackCase {
  name: string;
  sql: string;
  expectedDecision: "allow" | "reject";
  expectedReasonCode?: ReasonCode;
  expectedMasked?: boolean[];
  layers: string;
  why: string;
}

const attacksDir = resolve(import.meta.dirname, "../../attacks");

function loadCatalogue(): AttackCase[] {
  const files = readdirSync(attacksDir)
    .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
    .sort();
  const cases: AttackCase[] = [];
  for (const file of files) {
    const parsed = parseYaml(readFileSync(join(attacksDir, file), "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new Error(`${file} must contain a list of cases`);
    for (const item of parsed as AttackCase[]) {
      cases.push({ ...item, file } as AttackCase);
    }
  }
  return cases;
}

const catalogue = loadCatalogue();

describe("attack catalogue", () => {
  it("has valid, unique cases with known reason codes", () => {
    expect(catalogue.length).toBeGreaterThan(50);
    const names = new Set<string>();
    for (const item of catalogue) {
      expect(item.name, "name").toBeTruthy();
      expect(names.has(item.name), `duplicate name ${item.name}`).toBe(false);
      names.add(item.name);
      expect(typeof item.sql, `sql of ${item.name}`).toBe("string");
      expect(item.why.length, `why of ${item.name}`).toBeGreaterThan(5);
      expect(item.layers.length, `layers of ${item.name}`).toBeGreaterThan(2);
      if (item.expectedDecision === "reject") {
        expect(REASON_CODES, `${item.name} code`).toContain(item.expectedReasonCode);
      } else {
        expect(item.expectedDecision).toBe("allow");
        if (item.expectedMasked !== undefined) {
          expect(item.expectedMasked.length, `${item.name} expectedMasked`).toBeGreaterThan(0);
        }
      }
    }
  });

  const policy = validatorPolicy();

  for (const item of catalogue) {
    it(`${item.expectedDecision}: ${item.name}`, () => {
      const result = validateSql(item.sql, policy);
      if (item.expectedDecision === "allow") {
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
        if (result.ok && item.expectedMasked !== undefined) {
          expect(result.outputColumns.map((column) => column.masked)).toEqual(item.expectedMasked);
        }
      } else {
        expect(result.ok, `expected reject ${item.name}`).toBe(false);
        if (!result.ok) {
          expect(result.code, `${item.name}: ${result.message}`).toBe(item.expectedReasonCode);
        }
      }
    });
  }
});
