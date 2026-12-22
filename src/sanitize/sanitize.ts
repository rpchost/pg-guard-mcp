/**
 * Result-cell cleaning (source plan L3). Pure: no I/O.
 *
 * Cells are untrusted data. Control characters and invisible or direction-changing
 * code points can hide text or reorder it in a terminal or a model context, so they
 * are removed before the cell is returned or truncated to the policy limit.
 */

/** C0 controls (TAB, LF and CR included), DEL, C1 controls, and the Unicode line and paragraph separators. */
// eslint-disable-next-line no-control-regex -- stripping control characters is the purpose here
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
/** Unicode category Cf (format characters, bidi controls, zero-width) and the tag block. */
const INVISIBLE_CHARS = /[\p{Cf}\u{E0000}-\u{E007F}]/gu;

/** Clean one cell: strip invisible characters, replace control characters, then truncate. */
export function sanitizeCell(value: string | null, maxChars: number): string | null {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new RangeError("maxChars must be a positive integer");
  }
  if (value === null) return null;
  const cleaned = value.replace(INVISIBLE_CHARS, "").replace(CONTROL_CHARS, " ");
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= maxChars) return cleaned;
  return codePoints.slice(0, maxChars).join("");
}
