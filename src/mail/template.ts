/**
 * Mail templating that can't run code: `{{ name }}` placeholders and the `html` tagged template.
 *
 * **Why so small?** A template language with expressions, helpers or partials is a code-execution
 * surface (server-side template injection) the moment a template or a value comes from data. Here
 * a placeholder is a dotted path into the data you passed, nothing else:
 *
 * - `{{ name }}`, `{{ user.name }}`: own data properties only (`__proto__`, `constructor` and
 *   `prototype` are refused), strings, numbers, bigints and booleans only;
 * - in an HTML template every value is HTML-escaped (`&`, `<`, `>`, `"`, `'`), unless it is
 *   {@link SafeHtml} (made by {@link html} or, explicitly, {@link trustedHtml});
 * - `@{{` writes a literal `{{` (Blade's escape);
 * - a missing, `null` or non-scalar value **fails** (`mail_invalid_message`, reason `template`)
 *   instead of printing an empty string or `[object Object]`, so a renamed field can't silently
 *   send a broken mail.
 *
 * Anything richer (loops, conditions, layouts) is plain TypeScript with the `html` tag:
 *
 * ```ts
 * const rows = html`${items.map((item) => html`<li>${item.name}</li>`)}`
 * ```
 *
 * @module
 */
import { invalidMessage } from './errors.ts'

/**
 * HTML that is already safe to insert as it is. Made by {@link html} (which escapes what it
 * interpolates) or by {@link trustedHtml} (your own markup, never user input).
 *
 * @example
 * const greeting: SafeHtml = html`<p>Hi ${name}</p>`
 */
export class SafeHtml {
  /** The markup. */
  readonly value: string

  constructor(value: string) {
    this.value = value
  }

  /** The markup, so a `SafeHtml` works where a string is expected. */
  toString(): string {
    return this.value
  }
}

/**
 * Values a placeholder or an `html` interpolation accepts.
 *
 * @example
 * const value: TemplateValue = 42
 */
export type TemplateValue = string | number | bigint | boolean | SafeHtml

/**
 * The data of a template: values, or nested records of values (`{{ user.name }}`).
 *
 * @example
 * const data: TemplateData = { user: { name: 'Ada' }, total: 12 }
 */
export interface TemplateData {
  readonly [key: string]: TemplateValue | TemplateData | null | undefined
}

/** What `html` interpolates: values, nothing (`null`, `undefined`, `false`) or lists of them. */
export type HtmlInterpolation = TemplateValue | null | undefined | readonly HtmlInterpolation[]

/**
 * Escape text for HTML (element content and quoted attribute values).
 *
 * @example
 * escapeHtml('<b>"Tom" & Jerry</b>') // '&lt;b&gt;&quot;Tom&quot; &amp; Jerry&lt;/b&gt;'
 */
export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * Mark your own, trusted markup as safe. Never pass user input: that is exactly the XSS this
 * module prevents.
 *
 * @example
 * const footer = trustedHtml('<hr><small>Example Ltd</small>')
 */
export function trustedHtml(markup: string): SafeHtml {
  return new SafeHtml(markup)
}

/**
 * The `html` tag: interpolated values are escaped; `SafeHtml` (nested `html`) is inserted as it
 * is; arrays are joined; `null`, `undefined` and `false` print nothing (for `${cond && html`…`}`).
 * Objects and functions are refused, so `[object Object]` can never reach a mail.
 *
 * Escaping covers element content and **quoted** attribute values. It does not make a URL safe:
 * check that links you build from data start with `https://`.
 *
 * @example
 * html`<a href="${url}">${label}</a>` // SafeHtml with url and label escaped
 */
export function html(
  strings: TemplateStringsArray,
  ...values: readonly HtmlInterpolation[]
): SafeHtml {
  let out = strings[0] ?? ''
  values.forEach((value, index) => {
    out += interpolate(value, index) + (strings[index + 1] ?? '')
  })
  return new SafeHtml(out)
}

function interpolate(value: HtmlInterpolation, index: number): string {
  if (value === null || value === undefined || value === false) return ''
  if (value instanceof SafeHtml) return value.value
  if (Array.isArray(value))
    return (value as readonly HtmlInterpolation[]).map((item) => interpolate(item, index)).join('')
  if (typeof value === 'string') return escapeHtml(value)
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean')
    return escapeHtml(String(value))
  throw invalidMessage(
    'template',
    `html\`…\`: interpolation #${index + 1} is not text, a number, html\`…\` or a list of them; format it first.`,
    { variable: `#${index + 1}` },
  )
}

const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const PLACEHOLDER = /@\{\{|\{\{\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)?\s*\}\}|\{\{/g

/**
 * Render a `{{ placeholder }}` template. `mode: 'html'` escapes every value (except
 * {@link SafeHtml}); `mode: 'text'` inserts values as they are (plain-text bodies need no
 * escaping). `field` names the template in errors (`content.html`).
 *
 * @example
 * renderTemplate('<p>Hi {{ user.name }}</p>', { user: { name: '<Ada>' } }, 'html', 'content.html')
 * // '<p>Hi &lt;Ada&gt;</p>'
 */
export function renderTemplate(
  template: string,
  data: TemplateData,
  mode: 'html' | 'text',
  field: string,
): string {
  return template.replace(PLACEHOLDER, (match: string, path: string | undefined) => {
    if (match === '@{{') return '{{'
    if (path === undefined)
      throw invalidMessage(
        'template',
        `${field}: "${match.slice(0, 40)}" is not a placeholder. Use {{ name }} or {{ user.name }} (no expressions), or @{{ for a literal "{{".`,
        { field },
      )
    const value = lookup(data, path, field)
    if (value instanceof SafeHtml) return value.value
    const text = String(value)
    return mode === 'html' ? escapeHtml(text) : text
  })
}

function lookup(data: TemplateData, path: string, field: string): TemplateValue {
  let current: TemplateValue | TemplateData | null | undefined = data
  for (const segment of path.split('.')) {
    if (FORBIDDEN_SEGMENTS.has(segment))
      throw invalidMessage('template', `${field}: {{ ${path} }} uses a forbidden name.`, {
        field,
        variable: path,
      })
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      current = undefined
      break
    }
    current = current[segment]
  }
  if (
    typeof current === 'string' ||
    typeof current === 'number' ||
    typeof current === 'bigint' ||
    typeof current === 'boolean' ||
    current instanceof SafeHtml
  )
    return current
  throw invalidMessage(
    'template',
    current === undefined || current === null
      ? `${field}: {{ ${path} }} has no value. Pass it in content().with, or remove the placeholder.`
      : `${field}: {{ ${path} }} is not text or a number; format it before passing it.`,
    { field, variable: path },
  )
}

function isRecord(value: unknown): value is TemplateData {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (value instanceof SafeHtml) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
