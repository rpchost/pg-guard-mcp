import { describe, expect, it } from "vitest";
import { PARTIAL_MARKER, REDACTED, strategyFor } from "../../../src/masking/index.js";
import type { MaskRule } from "../../../src/policy/index.js";

describe("mask strategies", () => {
  it("redact replaces values and keeps NULL", () => {
    const strategy = strategyFor({ kind: "redact" });
    expect(strategy.mask("secret")).toBe(REDACTED);
    expect(strategy.mask("")).toBe(REDACTED);
    expect(strategy.mask(null)).toBeNull();
  });

  it("null returns NULL for every value", () => {
    const strategy = strategyFor({ kind: "null" });
    expect(strategy.mask("secret")).toBeNull();
    expect(strategy.mask(null)).toBeNull();
  });

  it("partial keepFirst keeps the prefix and hides the rest", () => {
    const rule: MaskRule = { kind: "partial", keepFirst: 2, keepLast: 0, keepDomain: false };
    const strategy = strategyFor(rule);
    expect(strategy.mask("secret")).toBe(`se${PARTIAL_MARKER}`);
    expect(strategy.mask(null)).toBeNull();
  });

  it("partial keepLast keeps the suffix and hides the rest", () => {
    const rule: MaskRule = { kind: "partial", keepFirst: 0, keepLast: 4, keepDomain: false };
    const strategy = strategyFor(rule);
    expect(strategy.mask("12345678")).toBe(`${PARTIAL_MARKER}5678`);
  });

  it("partial does not reveal the length of short values", () => {
    expect(
      strategyFor({ kind: "partial", keepFirst: 3, keepLast: 0, keepDomain: false }).mask("abc"),
    ).toBe(REDACTED);
    expect(
      strategyFor({ kind: "partial", keepFirst: 0, keepLast: 3, keepDomain: false }).mask("ab"),
    ).toBe(REDACTED);
  });

  it("partial keepDomain keeps the domain and hides the local part", () => {
    const rule: MaskRule = { kind: "partial", keepFirst: 0, keepLast: 0, keepDomain: true };
    const strategy = strategyFor(rule);
    expect(strategy.mask("alice@example.com")).toBe(`${PARTIAL_MARKER}@example.com`);
    expect(strategy.mask("a@b@example.com")).toBe(`${PARTIAL_MARKER}@example.com`);
    expect(strategy.mask("no-at-sign")).toBe(REDACTED);
    expect(strategy.mask("@example.com")).toBe(REDACTED);
  });

  it("partial masks by code point, not UTF-16 unit", () => {
    const rule: MaskRule = { kind: "partial", keepFirst: 1, keepLast: 0, keepDomain: false };
    expect(strategyFor(rule).mask("\u{1F600}x")).toBe(`\u{1F600}${PARTIAL_MARKER}`);
  });

  it("fails closed on an unknown rule", () => {
    expect(() => strategyFor({ kind: "hash" } as unknown as MaskRule)).toThrow("unknown mask rule");
  });
});
