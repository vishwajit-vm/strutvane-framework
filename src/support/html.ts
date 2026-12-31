/**
 * The one HTML escaper of the framework.
 *
 * The mail templates, the debug and error pages and the API docs page each used to carry their
 * own copy. They agreed today, but copies of escaping code drift, and a drifted escaper is an XSS
 * bug. So there is one implementation here (a dependency-free leaf every module may import), and
 * the public `escapeHtml` on the root entry is this function (RFC-0042 §12.1).
 *
 * @module
 */

/**
 * Escape text for HTML element content and quoted attribute values (single or double quotes).
 * Escapes `&`, `<`, `>`, `"` and `'`; `&` first, so nothing is escaped twice.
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
