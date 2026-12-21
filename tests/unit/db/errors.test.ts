import { describe, expect, it } from "vitest";

import { mapDatabaseError, safeFailure } from "../../../src/db/index.js";

describe("database error mapping", () => {
  it("maps SQLSTATE classes to safe codes", () => {
    expect(mapDatabaseError({ code: "57014" }).code).toBe("QUERY_TIMEOUT");
    expect(mapDatabaseError({ code: "42501" }).code).toBe("PERMISSION_DENIED");
    expect(mapDatabaseError({ code: "28P01" }).code).toBe("PERMISSION_DENIED");
    expect(mapDatabaseError({ code: "22P02" }).code).toBe("INVALID_QUERY");
    expect(mapDatabaseError({ code: "42601" }).code).toBe("INVALID_QUERY");
    expect(mapDatabaseError({ code: "3D000" }).code).toBe("INVALID_QUERY");
    expect(mapDatabaseError({ code: "08006" }).code).toBe("DATABASE_UNAVAILABLE");
    expect(mapDatabaseError({ code: "ECONNREFUSED" }).code).toBe("DATABASE_UNAVAILABLE");
    expect(mapDatabaseError({ code: "ENOTFOUND" }).code).toBe("DATABASE_UNAVAILABLE");
    expect(mapDatabaseError({ code: "XX000" }).code).toBe("INTERNAL");
    expect(mapDatabaseError(new Error("boom")).code).toBe("INTERNAL");
    expect(mapDatabaseError("boom").code).toBe("INTERNAL");
    expect(mapDatabaseError(null).code).toBe("INTERNAL");
  });

  it("never echoes database error text", () => {
    const failure = mapDatabaseError({
      code: "22P02",
      message: "invalid input syntax for type integer: secret-value",
      detail: "secret-detail",
    });
    expect(failure.ok).toBe(false);
    expect(failure.message).not.toContain("secret");
    expect(failure.message).not.toContain("invalid input syntax");
    expect(Object.keys(failure).sort()).toEqual(["code", "message", "ok"]);
  });

  it("returns fixed messages for every safe code", () => {
    for (const code of [
      "QUERY_TIMEOUT",
      "PERMISSION_DENIED",
      "INVALID_QUERY",
      "RESULT_TOO_LARGE",
      "DATABASE_UNAVAILABLE",
      "INTERNAL",
    ] as const) {
      const failure = safeFailure(code);
      expect(failure.code).toBe(code);
      expect(failure.message.length).toBeGreaterThan(5);
      expect(failure.message).not.toContain("SELECT");
    }
  });
});
