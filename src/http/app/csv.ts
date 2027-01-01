/**
 * One CSV cell, safe to open in a spreadsheet (RFC-0046 §4.3): the export route writes every cell
 * through {@link csvCell}, and add-ons that write CSV can use the same function instead of
 * keeping their own copy of the rule.
 *
 * **Why neutralise:** a spreadsheet treats a cell starting with `=`, `+`, `-` or `@` (and, in some
 * programs, a tab or carriage return) as a formula. A customer named `=HYPERLINK("http://evil",
 * "Click")` would become a live link in whoever opens the export (CSV injection, OWASP). Such a
 * value is prefixed with `'`, which spreadsheets show as text.
 *
 * **Why by column kind:** a negative amount in a decimal column (`"-12.50"`, a string in JSON
 * because decimals are exact) is a number, not a formula, and prefixing it would turn every
 * negative amount into text. So a value of a *numeric* column that is a plain number is written as
 * is; a numeric-looking value in a text column is still neutralised.
 *
 * **Why inside the cell too:** a spreadsheet whose list separator is `;` (German, French and
 * other locales) splits a comma-separated line at every `;`, quotes or not, so `x;=cmd|…` would
 * start a new cell with `=`. A formula character right after a `;`, `,` or tab inside a text cell
 * gets the same `'`, and a cell holding `;` or a tab is quoted, so it stays one cell wherever the
 * quotes are honoured.
 *
 * @module
 */

/** The first characters a spreadsheet may read as the start of a formula. */
const FORMULA_START = /^[=+\-@\t\r]/
/** A plain number: what a numeric column's value may be written as without neutralising. */
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/
/** A formula character right after a separator some spreadsheet may split the cell at. */
const INNER_FORMULA = /([;,\t])(?=[=+\-@])/g
/** Characters that force a cell into quotes (RFC 4180, plus `;` and tab for other locales). */
const NEEDS_QUOTES = /[",;\t\r\n]/

/**
 * Write one value as a CSV cell: `null`/`undefined` empty, booleans and numbers as text, objects
 * (JSON columns) as JSON text, a leading formula character neutralised unless the column is
 * numeric and the value a plain number (also right after a `;`, `,` or tab inside the text), and
 * quoted (doubled quotes) when it holds `"`, `,`, `;`, a tab, CR or LF.
 *
 * @example
 * csvCell('=1+1') // "'=1+1"
 * csvCell('-12.50', true) // '-12.50' (a decimal column)
 * csvCell('-12.50') // "'-12.50" (a text column)
 * csvCell('a,"b"') // '"a,""b"""'
 */
export function csvCell(value: unknown, numeric = false): string {
  if (value === null || value === undefined) return ''
  let text: string
  if (typeof value === 'string') text = value
  else if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean')
    text = String(value)
  else if (value instanceof Date) text = value.toISOString()
  else text = JSON.stringify(value) ?? ''
  const plainNumber =
    (numeric || typeof value === 'number' || typeof value === 'bigint') && PLAIN_NUMBER.test(text)
  if (!plainNumber) {
    if (FORMULA_START.test(text)) text = `'${text}`
    text = text.replace(INNER_FORMULA, "$1'")
  }
  return NEEDS_QUOTES.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/**
 * One CSV line (CRLF-terminated, RFC 4180) from cells already in column order.
 *
 * @example
 * csvLine(['id', 'name'], [false, false]) // 'id,name\r\n'
 */
export function csvLine(values: readonly unknown[], numeric: readonly boolean[] = []): string {
  return `${values.map((value, index) => csvCell(value, numeric[index] === true)).join(',')}\r\n`
}
