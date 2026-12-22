import { describe, expect, it } from "vitest";
import { sanitizeCell } from "../../../src/sanitize/index.js";

describe("sanitizeCell", () => {
  it("keeps plain text and NULL unchanged", () => {
    expect(sanitizeCell("hello", 500)).toBe("hello");
    expect(sanitizeCell(null, 500)).toBeNull();
  });

  it("replaces control characters with a space", () => {
    expect(sanitizeCell("a\u0000b\u001Bc", 500)).toBe("a b c");
    expect(sanitizeCell("line1\nline2\r\nline3\ttab", 500)).toBe("line1 line2  line3 tab");
    expect(sanitizeCell("c1\u0085\u009F", 500)).toBe("c1  ");
  });

  it("replaces the Unicode line and paragraph separators", () => {
    expect(sanitizeCell("a\u2028b\u2029c", 500)).toBe("a b c");
  });

  it("removes invisible and direction-changing characters", () => {
    const rlo = "\u202E"; // right-to-left override
    const zwsp = "\u200B"; // zero-width space
    const bom = "\uFEFF";
    const tag = "\u{E0041}"; // tag block character used for hidden text
    expect(sanitizeCell(`ad${rlo}min${zwsp}${bom}${tag}`, 500)).toBe("admin");
  });

  it("strips only the tag block and format characters, not normal non-ASCII text", () => {
    const text = "café 日本語 \u{1F600}";
    expect(sanitizeCell(text, 500)).toBe(text);
  });

  it("truncates by code points at the limit", () => {
    expect(sanitizeCell("abcdef", 3)).toBe("abc");
    expect(sanitizeCell("a\u{1F600}b\u{1F600}", 3)).toBe("a\u{1F600}b");
  });

  it("removes invisible characters before truncating", () => {
    expect(sanitizeCell("\u200B\u200Babc", 3)).toBe("abc");
  });

  it("rejects an invalid limit", () => {
    expect(() => sanitizeCell("x", 0)).toThrow(RangeError);
    expect(() => sanitizeCell("x", 1.5)).toThrow(RangeError);
  });
});
