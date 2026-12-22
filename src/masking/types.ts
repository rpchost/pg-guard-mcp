/** Minimal field metadata needed for the result-origin check. Matches the db layer shape. */
export interface ResultFieldOrigin {
  readonly name: string;
  readonly tableId: number;
  readonly columnId: number;
}

/** Column ids mapped back to policy names. Same shape as the db catalog map. */
export interface CatalogOriginLike {
  readonly schema: string;
  readonly table: string;
  readonly column: string;
}

export type CatalogOriginLookup = (
  tableId: number,
  columnId: number,
) => CatalogOriginLike | undefined;

/** Minimal execution result needed by result preparation. Matches the db layer success shape. */
export interface ResultInput {
  readonly columns: readonly string[];
  readonly fields: readonly ResultFieldOrigin[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly bytesReceived: number;
}

/** Stable code for a result that does not match the compiled policy (source plan L3). */
export const INTERNAL_POLICY_MISMATCH = "INTERNAL_POLICY_MISMATCH" as const;

export interface MaskedResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly bytesReceived: number;
  readonly maskedColumnCount: number;
}

export type OriginCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type ResultPreparation =
  | { readonly ok: true; readonly result: MaskedResult }
  | {
      readonly ok: false;
      readonly code: typeof INTERNAL_POLICY_MISMATCH;
      readonly message: string;
    };
