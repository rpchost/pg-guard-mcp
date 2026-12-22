export {
  CATALOG_ORIGINS_SQL,
  loadCatalogOrigins,
  originKey,
  type CatalogOrigin,
  type CatalogOriginMap,
} from "./catalog-origins.js";
export { BYTE_OVERHEAD, executeQuery, type ExecutorDeps } from "./executor.js";
export { mapDatabaseError, safeFailure } from "./errors.js";
export { buildClientConfig, PgSession, PgSessionFactory, RAW_TYPES } from "./pg-session.js";
export { buildMetadataClientConfig, PgMetadataClient } from "./pg-metadata.js";
export {
  formatSelfCheckReport,
  MIN_SERVER_MAJOR,
  PARSER_MAJOR,
  runStartupSelfChecks,
  SELF_CHECK_SQL,
  type SelfCheckReport,
  type SelfCheckResult,
  type SelfCheckStatus,
} from "./self-check.js";
export type {
  DbConnectionSettings,
  DbSession,
  DbSessionFactory,
  FetchedRows,
  MetadataClient,
  MetadataQueryResult,
  QueryExecutionFailure,
  QueryExecutionOutcome,
  QueryExecutionSuccess,
  ResultField,
  SafeErrorCode,
} from "./types.js";
