/** Complexity limits on the parsed AST (source plan rule 11). */
export const VALIDATOR_LIMITS = Object.freeze({
  maxAstDepth: 32,
  maxNodeCount: 2000,
  maxJoins: 8,
  maxSubqueryDepth: 4,
  maxInListLength: 100,
  maxArrayElements: 100,
  maxValuesRows: 100,
  maxValuesRowWidth: 100,
});

/** PostgreSQL FRAMEOPTION_DEFAULTS bitmask for the default window frame. */
export const DEFAULT_WINDOW_FRAME_OPTIONS = 1058;
