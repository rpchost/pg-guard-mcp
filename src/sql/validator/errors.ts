import type { ReasonCode } from "./types.js";

/** Internal rejection signal. Never escapes validateSql. */
export class RejectError extends Error {
  readonly code: ReasonCode;

  constructor(code: ReasonCode, message: string) {
    super(message);
    this.name = "RejectError";
    this.code = code;
  }
}

export function reject(code: ReasonCode, message: string): never {
  throw new RejectError(code, message);
}
