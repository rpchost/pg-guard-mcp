import type { MaskRule } from "../policy/index.js";

/**
 * Mask strategies (Strategy pattern, source plan section 7.2).
 * Each strategy has the same contract, so the caller does not know which one is used.
 */

export const REDACTED = "[REDACTED]";
/** Fixed marker; it must not reveal the real length of the value. */
export const PARTIAL_MARKER = "***";

export interface MaskStrategy {
  mask(value: string | null): string | null;
}

class RedactStrategy implements MaskStrategy {
  mask(value: string | null): string | null {
    return value === null ? null : REDACTED;
  }
}

class NullStrategy implements MaskStrategy {
  mask(): null {
    return null;
  }
}

class PartialStrategy implements MaskStrategy {
  private readonly keepFirst: number;
  private readonly keepLast: number;
  private readonly keepDomain: boolean;

  constructor(rule: Extract<MaskRule, { kind: "partial" }>) {
    this.keepFirst = rule.keepFirst;
    this.keepLast = rule.keepLast;
    this.keepDomain = rule.keepDomain;
  }

  mask(value: string | null): string | null {
    if (value === null) return null;
    const chars = Array.from(value);
    if (this.keepDomain) {
      const at = value.lastIndexOf("@");
      // A domain mask on a value without a usable domain would leak the whole value.
      if (at <= 0) return REDACTED;
      return `${PARTIAL_MARKER}${value.slice(at)}`;
    }
    const keep = this.keepFirst > 0 ? this.keepFirst : this.keepLast;
    if (keep <= 0 || chars.length <= keep) return REDACTED;
    if (this.keepFirst > 0) {
      return `${chars.slice(0, keep).join("")}${PARTIAL_MARKER}`;
    }
    return `${PARTIAL_MARKER}${chars.slice(-keep).join("")}`;
  }
}

/** Map a compiled mask rule to its strategy. Unknown rules fail closed. */
export function strategyFor(rule: MaskRule): MaskStrategy {
  switch (rule.kind) {
    case "redact":
      return new RedactStrategy();
    case "null":
      return new NullStrategy();
    case "partial":
      return new PartialStrategy(rule);
    default:
      throw new Error("unknown mask rule");
  }
}
