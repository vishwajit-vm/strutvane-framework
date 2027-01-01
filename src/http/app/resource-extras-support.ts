/**
 * The request-shape helpers behind the RFC-0046 resource extras (`ResourceController.options`,
 * `count`, `export`, the bulk actions and the trash): which query names each one accepts, how a
 * batch body is read and bounded, how a per-item error is re-addressed to its place in the batch,
 * and the export stream. Kept out of the controller so each piece is small and tested on its own.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Logger } from '../../contracts/logger.ts'
import { type IssueInput, StrutvaneError, ValidationError } from '../../core/errors/errors.ts'
import { csvLine } from './csv.ts'

/** `filter[status]` and `filter[status][in]` (and the PHP `[]` form): any filter name. */
const FILTER = /^filter\[[^\][]*\](?:\[[^\][]*\](?:\[\])?)?$/

/**
 * A copy of `query` with only the names a route accepts; every other name is refused at once
 * (422 `unknown_parameter`, the index's own issue), so a client learns a picker takes no
 * `include` instead of getting a silently different answer.
 *
 * @example
 * narrowQuery(ctx.query, new Set(['search']), true) // search and filter[…] only
 */
export function narrowQuery(
  query: URLSearchParams,
  allowed: ReadonlySet<string>,
  filters: boolean,
): URLSearchParams {
  const issues: IssueInput[] = []
  const narrowed = new URLSearchParams()
  for (const key of new Set(query.keys())) {
    if (allowed.has(key) || (filters && FILTER.test(key))) {
      for (const value of query.getAll(key)) narrowed.append(key, value)
      continue
    }
    issues.push({ path: ['query', key], code: 'unknown_parameter', params: { name: key } })
  }
  if (issues.length > 0) throw new ValidationError(issues)
  return narrowed
}

/**
 * The list a bulk body carries: `{ "data": [objects] }` or `{ "ids": [ids] }`. Anything else is
 * `invalid_body`; an empty list `batch_empty`; more than `max` items `batch_too_large`, before
 * any item is looked at (RFC-0046 §4.4).
 *
 * @example
 * const items = readBatch(await ctx.body(), 'data', 100)
 */
export function readBatch(body: unknown, key: 'data' | 'ids', max: number): readonly unknown[] {
  const list =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Readonly<Record<string, unknown>>)[key]
      : undefined
  const extra =
    typeof body === 'object' && body !== null
      ? Object.keys(body).filter((name) => name !== key)
      : []
  if (!Array.isArray(list) || extra.length > 0)
    throw new ValidationError([{ path: [], code: 'invalid_body' }])
  if (list.length === 0) throw new ValidationError([{ path: [key], code: 'batch_empty' }])
  if (list.length > max)
    throw new ValidationError([{ path: [key], code: 'batch_too_large', params: { max } }])
  return list
}

/**
 * `true` for a refusal (any Strutvane error answering 403): a policy, a form request's
 * `authorize()` or a `resource.beforeWrite` handler said no. Matched by status, not class, so a
 * refusal thrown by an add-on built against another copy of the framework still counts.
 *
 * @example
 * isRefusal(new ForbiddenError()) // true
 */
export function isRefusal(error: unknown): boolean {
  return error instanceof StrutvaneError && error.status === 403
}

/**
 * The 403 of a batch: item `index` was refused, so nothing was written. The original refusal is
 * kept as the cause (for the log), never shown to the client.
 *
 * @example
 * throw bulkForbidden(3, error)
 */
export function bulkForbidden(index: number, cause: unknown): StrutvaneError {
  return new StrutvaneError('bulk_forbidden', { status: 403, params: { index }, cause })
}

/**
 * The issues of one item's `ValidationError`, re-addressed under its place in the batch
 * (`["email"]` of item 3 → `["data", 3, "email"]`).
 *
 * @example
 * issues.push(...itemIssues(error, ['data', 3]))
 */
export function itemIssues(
  error: ValidationError,
  prefix: readonly (string | number)[],
): IssueInput[] {
  return error.issues.map((issue) => ({ ...issue, path: [...prefix, ...issue.path] }))
}

/** A primary key value as a batch may name it: a string or a safe integer. */
export function isKeyValue(value: unknown): value is string | number {
  return (typeof value === 'string' && value !== '') || Number.isSafeInteger(value)
}

/**
 * One page of an export: the rows to write (a page may hold fewer than it read, when `view`
 * refused some) and whether it was the last.
 */
export interface ExportBatch {
  readonly rows: readonly Readonly<Record<string, unknown>>[]
  readonly last: boolean
}

/** What {@link exportStream} needs. */
export interface ExportStreamOptions {
  readonly format: 'csv' | 'json'
  /** The CSV columns, in order, and which of them are numeric (RFC-0046 §4.3). */
  readonly columns: readonly string[]
  readonly numeric: readonly boolean[]
  /** Page `number` (from 1) of records as JSON objects; `last` ends the export. */
  readonly page: (number: number) => Promise<ExportBatch>
  /** Rows past this are never written, even when rows were added after the count. */
  readonly maxRows: number
  readonly totalTimeoutMs: number
  readonly idleTimeoutMs: number
  readonly logger: Logger
  readonly resource: string
}

/**
 * The export body: a `ReadableStream` that reads the next page only when the client has taken the
 * previous one (backpressure), inside the request's async context (tenant, connection, app), with
 * a total and an idle deadline. A database error after the first byte errors the stream, which
 * aborts the response, so a client never gets a short file that looks complete.
 *
 * @example
 * return new Response(exportStream({ format: 'csv', columns, numeric, page, maxRows, … }))
 */
export function exportStream(options: ExportStreamOptions): ReadableStream<Uint8Array> {
  // The pulls run later, on whatever context the server's writer has: take the request's now.
  const inRequest = AsyncLocalStorage.snapshot()
  const encoder = new TextEncoder()
  let number = 0
  let written = 0
  let idle: ReturnType<typeof setTimeout> | undefined
  let total: ReturnType<typeof setTimeout> | undefined
  const stop = (): void => {
    clearTimeout(idle)
    clearTimeout(total)
    idle = undefined
    total = undefined
  }
  const deadline = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    which: 'total' | 'idle',
  ): void => {
    stop()
    options.logger.warn('An export stream was cut off at its deadline.', {
      resource: options.resource,
      deadline: which,
      rows: written,
    })
    controller.error(new Error(`export ${which} deadline passed`))
  }
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        total = setTimeout(() => deadline(controller, 'total'), options.totalTimeoutMs)
        total.unref?.()
        controller.enqueue(
          encoder.encode(options.format === 'csv' ? csvLine(options.columns) : '{"data":['),
        )
      },
      async pull(controller) {
        clearTimeout(idle)
        try {
          number += 1
          const batch: ExportBatch =
            written >= options.maxRows
              ? { rows: [], last: true }
              : await inRequest(() => options.page(number))
          if (total === undefined) return // a deadline passed while the page was read
          const kept = batch.rows.slice(0, options.maxRows - written)
          let text = ''
          for (const row of kept) {
            if (options.format === 'csv')
              text += csvLine(
                options.columns.map((column) => row[column]),
                options.numeric,
              )
            else text += `${written === 0 ? '' : ','}${JSON.stringify(row)}`
            written += 1
          }
          if (text !== '') controller.enqueue(encoder.encode(text))
          if (batch.last || written >= options.maxRows) {
            if (options.format === 'json') controller.enqueue(encoder.encode(']}'))
            stop()
            controller.close()
            return
          }
          idle = setTimeout(() => deadline(controller, 'idle'), options.idleTimeoutMs)
          idle.unref?.()
        } catch (error) {
          stop()
          options.logger.error(
            'An export stream failed after it started; the download was aborted.',
            {
              resource: options.resource,
              rows: written,
              error: error instanceof Error ? error.message : String(error),
            },
          )
          controller.error(error)
        }
      },
      cancel() {
        stop()
      },
    },
    { highWaterMark: 1 },
  )
}
