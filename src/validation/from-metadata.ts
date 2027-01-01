/**
 * Default validation rules derived from a resource's metadata: what `ResourceController` uses when
 * a controller doesn't name its own form request. Required columns are required on create, and
 * every message names the field in plain words.
 *
 * Which columns may be written (security review F-10, mass assignment; blueprint §5.2 "mass
 * assignment only through `fillable`"):
 * 1. When the model lists `fillable`, exactly those (and never hidden ones or the id).
 * 2. Otherwise the metadata's fillable, non-hidden columns *minus* names that are almost always
 *    server-owned (`isPrivilegeColumn`: `is_*` flags, `*_by`, state-change stamps such as
 *    `approved_at`, `role`, `plan`…), and foreign keys to an owner table
 *    (`users` by default), which the controller sets from the signed-in user.
 *
 * Every other key the client sends is a 422 `unknown_field` (form requests refuse unknown keys).
 *
 * @module
 */
import { z } from 'zod'
import { ValidationError } from '../core/errors/errors.ts'
import { LoggerToken } from '../core/tokens.ts'
import { maybeCurrentApplication } from '../foundation/current.ts'
import type { HttpContext } from '../http/app/context.ts'
import type { ResourceField, ResourceMetadata } from '../http/app/resource-model.ts'
import {
  DECIMAL_DEFAULTS,
  decimalIntegerDigits,
  INTEGER_RANGE,
  isPrivilegeColumn,
} from '../schema/columns.ts'
import { FormRequest, type StandardSchema } from './form-request.ts'

/**
 * `create` requires the required columns; `update` makes every column optional (PATCH semantics).
 *
 * @example
 * const mode: RequestMode = 'update'
 */
export type RequestMode = 'create' | 'update'

/**
 * Build the Zod schema for a resource.
 *
 * @example
 * schemaFromMetadata(Post.metadata(), 'create', Post.fillable).parse({ title: 'Hello' })
 */
export function schemaFromMetadata(
  resource: ResourceMetadata,
  mode: RequestMode,
  fillable?: readonly string[],
  ownerTables: readonly string[] = ['users'],
): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, z.ZodType> = {}
  for (const field of resource.fields) {
    if (!isWritable(field, fillable, ownerTables)) continue
    const base = fieldSchema(field)
    const withNull = field.nullable ? base.nullable() : base
    shape[field.name] = mode === 'create' && field.required ? withNull : withNull.optional()
  }
  return z.object(shape)
}

/**
 * Whether an auto resource may write a column (see the module comment for the rules).
 *
 * @example
 * isWritable(isAdminField, undefined, ['users']) // false: `is_*` is server-owned by default
 */
export function isWritable(
  field: ResourceField,
  fillable: readonly string[] | undefined,
  ownerTables: readonly string[],
): boolean {
  if (field.hidden || field.kind === 'id') return false
  if (fillable !== undefined) return fillable.includes(field.name)
  if (!field.fillable) return false
  // The same privilege-like names the metadata and the ORM refuse (framework#198: state-change
  // stamps such as `approved_at`, not every `*_at`).
  if (isPrivilegeColumn(field.name)) return false
  return field.references === undefined || !ownerTables.includes(field.references)
}

/** A decimal sent as text: digits, an optional sign and fraction, nothing else. */
const DECIMAL = /^-?\d{1,30}(\.\d{1,30})?$/

function fieldSchema(field: ResourceField): z.ZodType {
  const label = field.label
  const typeError =
    (expected: string) =>
    (issue: { readonly input: unknown }): string =>
      issue.input === undefined ? `${label} is required.` : `${label} must be ${expected}.`
  if (field.options !== undefined && field.options.length > 0) {
    const [first = '', ...rest] = field.options
    return z.enum([first, ...rest], {
      error: `${label} must be one of: ${field.options.join(', ')}.`,
    })
  }
  switch (field.cast) {
    case 'integer': {
      const whole = z
        .number({ error: typeError('a whole number') })
        .int({ error: `${label} must be a whole number.` })
      // A 32-bit `t.integer()` column: bounded here so every engine gives the same 422
      // (acceptance F-15). Bigger keys and `bigInteger` stay within JavaScript's safe integers.
      if (field.kind !== 'integer') return whole
      return whole
        .min(INTEGER_RANGE.min, { error: `${label} must be at least ${INTEGER_RANGE.min}.` })
        .max(INTEGER_RANGE.max, { error: `${label} must be at most ${INTEGER_RANGE.max}.` })
    }
    case 'number':
      return z.number({ error: typeError('a number') })
    case 'decimal':
      // The API returns decimals as strings (exact), so a form that sends one back must be valid.
      return z
        .union([z.number(), z.string()], { error: typeError('a number') })
        .refine(
          (value) => (typeof value === 'number' ? Number.isFinite(value) : DECIMAL.test(value)),
          {
            error: `${label} must be a number.`,
          },
        )
        .superRefine((value, ctx) => decimalFits(field, value, ctx))
    case 'boolean':
      return z.boolean({ error: typeError('true or false') })
    case 'datetime':
      return z.iso.datetime({ error: typeError('a date and time such as 2026-11-14T10:00:00Z') })
    case 'date':
      return z.iso.date({ error: typeError('a date such as 2026-11-14') })
    case 'json':
      return z.json()
    case 'string': {
      let text = z.string({ error: typeError('text') }).trim()
      if (field.required) text = text.min(1, { error: `${label} can't be empty.` })
      if (field.maxLength !== undefined)
        text = text.max(field.maxLength, {
          error: `${label} can be at most ${field.maxLength} characters.`,
        })
      return text
    }
  }
}

/**
 * A decimal must fit its column: at most `precision - scale` digits before the point and `scale`
 * after it (trailing zeros don't count). Too large was a 500 from the database (acceptance F-06,
 * 2026-12-01: `1e13` into `decimal(12, 2)` failed SQLite's CHECK); now it is a 422 `too_big` on the
 * field, on every engine.
 */
function decimalFits(field: ResourceField, value: number | string, ctx: z.RefinementCtx): void {
  // Not a number at all: the refine before this one already said so.
  if (typeof value === 'string' ? !DECIMAL.test(value) : !Number.isFinite(value)) return
  // A number is read as JavaScript prints it (its shortest exact form), as the ORM does.
  const match = PLAIN_DECIMAL.exec(typeof value === 'number' ? String(value) : value)
  const scale = field.scale ?? DECIMAL_DEFAULTS.scale
  const digits = decimalIntegerDigits(field)
  const integerPart = match?.[1]?.replace(/^0+/, '') ?? ''
  const fraction = match?.[2]?.replace(/0+$/, '') ?? ''
  // A number JavaScript prints with an exponent (1e21, 1e-7) is too large or too precise.
  const tooLarge =
    match === null ? Math.abs(Number(value)) >= 10 ** digits : integerPart.length > digits
  if (tooLarge)
    ctx.addIssue({
      code: 'too_big',
      origin: 'number',
      maximum: 10 ** digits,
      inclusive: false,
      input: value,
      message: `${field.label} can have at most ${digits} digit(s) before the decimal point.`,
    })
  else if (match === null || fraction.length > scale)
    ctx.addIssue({
      code: 'too_big',
      origin: 'number',
      maximum: 10 ** digits,
      inclusive: false,
      input: value,
      message: `${field.label} can have at most ${scale} decimal place(s).`,
    })
}

/** `-0012.50` → integer digits `0012`, fraction `50`. */
const PLAIN_DECIMAL = /^-?(\d+)(?:\.(\d+))?$/

/**
 * A form request whose rules come from the metadata. `ResourceController` uses it by default.
 *
 * @example
 * await new MetadataRequest(Post.metadata(), 'create', Post.fillable).validate(ctx)
 */
export class MetadataRequest extends FormRequest<Record<string, unknown>> {
  readonly #schema: z.ZodType<Record<string, unknown>>
  readonly #table: string
  readonly #hidden: ReadonlySet<string>

  constructor(resource: ResourceMetadata, mode: RequestMode, fillable?: readonly string[]) {
    super()
    this.#schema = schemaFromMetadata(resource, mode, fillable)
    this.#table = resource.table
    this.#hidden = new Set(
      resource.fields.filter((field) => field.hidden).map((field) => field.name),
    )
  }

  /**
   * Validate like every form request. A `.hidden()` column a client sends is refused exactly like
   * an unknown name (`unknown_field`), so the API is no oracle for hidden column names; the
   * developer learns why from the log instead, once per column (acceptance B-10: the refusal read
   * as if the column did not exist, with no way to find out how to set it).
   *
   * @example
   * await new MetadataRequest(Project.metadata(), 'create').validate(ctx) // 422 unknown_field; the log says why
   */
  override async validate(ctx: HttpContext): Promise<Record<string, unknown>> {
    try {
      return await super.validate(ctx)
    } catch (error) {
      if (error instanceof ValidationError && this.#hidden.size > 0)
        for (const issue of error.issues)
          if (
            issue.code === 'unknown_field' &&
            issue.path.length === 1 &&
            this.#hidden.has(String(issue.path[0]))
          )
            explainHiddenOnce(this.#table, String(issue.path[0]))
      throw error
    }
  }

  /**
   * The derived schema.
   *
   * @example
   * request.rules(ctx)
   */
  rules(_ctx: HttpContext): StandardSchema<Record<string, unknown>> {
    return this.#schema
  }
}

/** `table.column` pairs already explained, per app (the hint is for the developer, once). */
const explainedHidden = new WeakMap<object, Set<string>>()

/**
 * Log, once per column, why a client could not write a hidden column and how to set it. Outside an
 * app (validation used on its own) there is no logger, so nothing is logged.
 */
function explainHiddenOnce(table: string, column: string): void {
  const app = maybeCurrentApplication()
  // No current app (validation used on its own): nothing to log to.
  if (app === undefined) return
  const key = `${table}.${column}`
  let explained = explainedHidden.get(app)
  if (explained === undefined) {
    explained = new Set()
    explainedHidden.set(app, explained)
  }
  if (explained.has(key)) return
  explained.add(key)
  app.container
    .make(LoggerToken)
    .warn(
      `A request sent the hidden column ${key}; it was refused as unknown_field. A .hidden() column is never returned or accepted by the generated API, fillable included. Set it in server code (a controller's prepareForStore, a model hook), or remove .hidden() from the column in a new migration if clients may send it. Clients are not told the column exists; this hint is logged once per column.`,
    )
}
