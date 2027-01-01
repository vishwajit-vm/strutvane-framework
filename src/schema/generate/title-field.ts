/**
 * The column that names a row in lists, pickers, breadcrumbs, relation cells and search results
 * (`titleField` in `resources.json` and the manifest).
 *
 * **Why a guess, and why this order (framework#190):** a table whose title fell back to its key
 * showed customers as `20` and doctors as `961` on every screen, the first thing a newcomer sees
 * after `node strut migrate`. Tables rarely have a `name` column: they have `company_name`,
 * `full_name`, `reference` or `code`. So the guess walks from names that almost always mean "the
 * name of this row" to weaker hints:
 *
 * 1. `name`, `title`, `full_name`, `display_name`, `label`;
 * 2. any other `*_name` column (`company_name`, `first_name`), in column order;
 * 3. `reference`, `number`, `code`;
 * 4. the first required short text column (a NOT NULL `string`), then the first short text column;
 * 5. `email`, then another `*_email` column (contact data: only when nothing else names the row,
 *    so a table with a name never puts email addresses on every screen; phone numbers never);
 * 6. a slug, then the primary key.
 *
 * Only `string` (and, last, `slug`) columns count: long text, JSON, enums, dates and numbers make
 * poor titles. **Never a column the API doesn't return:** `.hidden()`, the model's `hidden`, a
 * secret (`.secret()` or a name like `password`, `*_token`), the tenant column and identity or
 * payment numbers (`ssn`, `passport_number`, `iban`, `card_number`) are skipped at every step, so a title can never expose them (the manifest would refuse such a title anyway and
 * fall back to the first field; this keeps the guess itself safe).
 *
 * An explicit per-model choice (`title: 'company_name'`, computed titles) is a planned RFC (R1 of
 * the 2027-01-01 UX study); until then the guess is the only source.
 *
 * @module
 */
import { type ColumnDef, isHiddenColumn, primaryKeyOf, type TableState } from '../columns.ts'

/** Step 1: names that almost always mean "the name of this row", strongest first. */
const NAME_COLUMNS = ['name', 'title', 'full_name', 'display_name', 'label'] as const

/** Step 3: identifiers people use to find a row (an order's reference, an item's code). */
const IDENTIFIER_COLUMNS = ['reference', 'number', 'code'] as const

/** Step 5: contact data, a title only when nothing else names the row. */
const CONTACT_COLUMNS = ['email'] as const

/** Contact columns: never picked by step 4; `email` and then `*_email` are step 5. */
const CONTACT_NAME = /(^|_)(email|phone|mobile)$/

/**
 * Identity and payment numbers that must never label a row on every screen, whatever the steps
 * say (`ssn`, `passport_number`, `iban`, `card_number`, `tax_number`, `national_id_number`…).
 */
const NEVER_TITLE =
  /(^|_)(ssn|social_security_number|passport_number|passport_no|iban|tax_number|tax_id|tin|ein|vat_number|national_id|national_id_number|nin|sin|nhs_number|aadhaar|aadhaar_number|pan|pan_number|card_number|cvv|cvc|pin|account_number|routing_number|sort_code|document_number|id_number|license_number|licence_number|maiden_name|security_answer|security_question|secret_answer|secret_question|answer|ip_address)$/

/**
 * Steps 4 and onwards skip numbers and ids nobody named as an identifier (`*_number`, `*_no`,
 * `*_id`): they are far more often personal or internal (`member_number`, `external_id`) than a
 * good label. `reference`, `number` and `code` (step 3) are the deliberate exceptions.
 */
const NUMBER_LIKE = /_(number|no|id)$/

/**
 * The title column of `table`: the first match of the steps above among the columns a client may
 * see, else the primary key (`id` when the table has none).
 *
 * @example
 * titleFieldOf(customers, new Set()) // 'company_name' for (id, company_name, contact_email)
 * titleFieldOf(patients, new Set(['first_name'])) // 'last_name': the model hides first_name
 */
export function titleFieldOf(table: TableState, modelHidden: ReadonlySet<string>): string {
  const candidates = table.columns.filter(
    (column) => column.kind === 'string' && isShowable(column, modelHidden),
  )
  const named = (name: string): ColumnDef | undefined =>
    candidates.find((column) => column.name === name)
  const found =
    firstOf(NAME_COLUMNS, named) ??
    candidates.find((column) => column.name.endsWith('_name')) ??
    firstOf(IDENTIFIER_COLUMNS, named) ??
    candidates.find((column) => !column.nullable && isPlainText(column)) ??
    candidates.find(isPlainText) ??
    firstOf(CONTACT_COLUMNS, named) ??
    candidates.find((column) => column.name.endsWith('_email')) ??
    table.columns.find(
      (column) => column.kind === 'slug' && isShowable(column, modelHidden) && !isContact(column),
    )
  return found?.name ?? primaryKeyOf(table)?.name ?? 'id'
}

/**
 * May this column label a row: a client may see it (not hidden, not a secret, not the tenant
 * column) and it is not an identity or payment number?
 */
function isShowable(column: ColumnDef, modelHidden: ReadonlySet<string>): boolean {
  return (
    !isHiddenColumn(column) &&
    column.tenant !== true &&
    !modelHidden.has(column.name) &&
    !NEVER_TITLE.test(column.name.toLowerCase())
  )
}

/** Step 4: a text column that is neither contact data nor a number-like name. */
function isPlainText(column: ColumnDef): boolean {
  return !isContact(column) && !NUMBER_LIKE.test(column.name.toLowerCase())
}

/** Contact columns are kept for step 5, not picked up by the "first text column" steps. */
function isContact(column: ColumnDef): boolean {
  return CONTACT_NAME.test(column.name.toLowerCase())
}

/** The first of `names` that `find` resolves. */
function firstOf(
  names: readonly string[],
  find: (name: string) => ColumnDef | undefined,
): ColumnDef | undefined {
  for (const name of names) {
    const column = find(name)
    if (column !== undefined) return column
  }
  return undefined
}
