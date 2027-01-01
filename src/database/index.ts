/**
 * The Strutvane ORM: connections and drivers, grammars, models, the query builder, relations,
 * casts and tenancy. Re-exported by `@strutvane/framework/database` (src/entries/database.ts).
 *
 * @module
 */

export { StatementCancelledError } from './db/cancel.ts'
export {
  type AfterCommitCallback,
  type AfterCommitOptions,
  Connection,
  type ConnectionOptions,
  QUERY_LISTENER_WARNING,
  type QueryEvent,
  SQLITE_LOCK_BUSY_TIMEOUT_MS,
  UNNAMED_CONNECTION,
} from './db/connection.ts'
export type {
  AcquireOptions,
  Driver,
  DriverSession,
  QueryResult,
  Row,
  StatementOptions,
} from './db/driver.ts'
export {
  afterCommit,
  type ConnectionResolver,
  connectionNamed,
  type DatabaseHelper,
  DEFAULT_CONNECTION,
  db,
  defaultConnection,
  forgetConnection,
  isConnectionName,
  runWithConnection,
  runWithConnections,
  transaction,
  useConnection,
} from './db/manager.ts'
export {
  connectMysqlFamily,
  detectMysqlServer,
  type MysqlCancelOptions,
  type MysqlPoolOptions,
  type MysqlServer,
  mysqlDriver,
} from './db/mysql-driver.ts'
export { type PgDriverOptions, type PgPoolSettings, pgDriver } from './db/pg-driver.ts'
export { pgliteDriver } from './db/pglite-driver.ts'
export { sqliteDriver } from './db/sqlite-driver.ts'
export { QueryAbortedError } from './orm/abort.ts'
export {
  type AggregateOptions,
  type AggregateRow,
  type AggregateSpec,
  avg,
  type BucketSpec,
  type BucketUnit,
  bucket,
  count,
  type GroupSpecOf,
  max,
  min,
  sum,
  type ValueSpec,
  type ValueSpecOf,
} from './orm/aggregate-spec.ts'
export {
  AggregateOutOfRangeError,
  AggregateTooManyGroupsError,
  type MinMaxResult,
  type NumericSumResult,
} from './orm/aggregates.ts'
export { Builder, type FilterOperator } from './orm/builder.ts'
export { type Cast, cast, json } from './orm/casts.ts'
export { configureOrm, type OrmConfig, type UnsafeTenancyEvent } from './orm/config.ts'
export {
  ReferenceViolationError,
  UniqueViolationError,
  ValueViolationError,
} from './orm/constraint-errors.ts'
export {
  CastError,
  LazyLoadingError,
  MassAssignmentError,
  ModelNotFoundError,
  OrmError,
  OrmUsageError,
  TenantBypassBlockedError,
  TenantBypassRelationError,
  TenantMismatchError,
  TenantRequiredError,
} from './orm/errors.ts'
export {
  currentModelEvents,
  type ModelEventDispatcher,
  type ModelEventPayload,
  type ModelEventVerb,
  modelEventName,
  runWithModelEvents,
} from './orm/events.ts'
export { canonicalKeyText } from './orm/key-text.ts'
export { loadMany, Model, ModelBase, type ModelClass, type ModelInstance } from './orm/model.ts'
export {
  type AnyModelClass,
  type PackageAggregateSpec,
  type PackageModelInstance,
  type PackageModelOptions,
  type PackageQuery,
  type PackageRow,
  packageModel,
} from './orm/package-model.ts'
export type { CursorPage, Page } from './orm/pagination.ts'
export { type RelationKind, relationSingular } from './orm/relation-methods.ts'
export type { BelongsTo, BelongsToMany, HasMany } from './orm/relations.ts'
export {
  MAX_PAGE_DEPTH,
  type OrmResourceMetadata,
  type ResourceModelOptions,
} from './orm/resource.ts'
export type { RelationContract, RelationShape } from './orm/runtime.ts'
export { currentTenant, runWithTenant } from './orm/tenancy.ts'
export { type TenantMode, tenantColumn, tenantMode } from './orm/tenancy-reads.ts'
export { runWithoutTenant, TenantScopeMissingError, unsafeRaw } from './orm/tenant-scope.ts'
export type {
  AggregatableColumnOf,
  JsonOf,
  QueryBuilder,
  RelationPath,
  ScopeQuery,
  Scopes,
  SummableColumnOf,
  WithCounts,
  WithRelations,
} from './orm/types.ts'
export {
  type ColumnOf,
  type JsonValue,
  type RowOf,
  registerSchema,
  type TableInfo,
  type TableName,
} from './schema/registry.ts'
export type { SchemaSnapshot } from './schema/snapshot.ts'
export { SqlFragment, type SqlTag, sql } from './sql/fragment.ts'
export {
  type Dialect,
  type Grammar,
  grammarFor,
  isMysqlFamily,
  mariadbGrammar,
  mysqlGrammar,
  postgresGrammar,
  type RenderedSql,
  type ServerCapabilities,
  sqliteGrammar,
} from './sql/grammar.ts'
