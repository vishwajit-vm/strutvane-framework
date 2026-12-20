/**
 * The plain HTML page a browser gets for a "not found" (acceptance B-18, 0.5.7).
 *
 * Why: an app answers its API under the API prefix with problem+json, and that stays so. But a
 * person who types a wrong address into a browser got a raw JSON document, from an app that
 * otherwise serves HTML pages (its welcome page, the admin UI). Laravel shows a small "404 | Not
 * Found" page there; so does this.
 *
 * What it is NOT: a debug page. It shows only what the problem body already shows (status,
 * title, trace id), never a stack, a path from the server or a request value. It is only used
 * when the client asked for HTML in a navigation (`GET`/`HEAD` with `text/html` in `Accept`) and
 * the request is not one the app answers as JSON (`ctx.wantsJson()`: under the API prefix, or
 * `json` in `Accept`, or the app's `shouldRenderJsonWhen()`); every other client keeps the
 * problem+json body, unchanged.
 *
 * @module
 */
import type { Problem } from '../contracts/problem.ts'
import { StrutvaneError } from '../core/errors/errors.ts'
import { escapeHtml } from './debug-page.ts'

/**
 * The page's Content-Security-Policy: no scripts, no requests, no framing; inline styles only.
 * Set on the response so the app's own CSP (which may allow more) never applies to it.
 */
export const ERROR_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

/** The statuses that get an HTML page for a browser navigation. Others stay problem+json. */
const HTML_STATUSES: ReadonlySet<number> = new Set([404])

/**
 * Should this failed request get the HTML page? Only a browser navigation (`GET`/`HEAD`, `Accept`
 * naming `text/html`) that does not want JSON, for a status that has a page.
 *
 * @example
 * wantsErrorPage(new Request('http://app.test/nope', { headers: { accept: 'text/html' } }), false, 404) // true
 * wantsErrorPage(new Request('http://app.test/api/nope', { headers: { accept: 'text/html' } }), true, 404) // false
 */
export function wantsErrorPage(request: Request, wantsJson: boolean, status: number): boolean {
  if (wantsJson || !errorPageVaries(request, status)) return false
  return /\btext\/html\b/i.test(request.headers.get('accept') ?? '')
}

/**
 * Could the answer to this failed request be the HTML page or problem+json depending on the
 * `Accept` header? Then the response, whichever it is, carries `Vary: Accept`, so a cache never
 * hands the HTML page to an API client or the JSON body to a browser for the same URL.
 *
 * @example
 * errorPageVaries(new Request('http://app.test/nope'), 404) // true
 * errorPageVaries(new Request('http://app.test/nope', { method: 'POST' }), 404) // false
 */
export function errorPageVaries(request: Request, status: number): boolean {
  if (!HTML_STATUSES.has(status)) return false
  return request.method === 'GET' || request.method === 'HEAD'
}

/**
 * The page for `problem`: its status and title, and the trace id support can search the logs for.
 * Every value is HTML-escaped.
 *
 * @example
 * const html = renderErrorPage({ type: 'about:blank', title: 'Not found', status: 404, code: 'not_found', traceId: 'req_1' })
 */
export function renderErrorPage(problem: Problem): string {
  const status = escapeHtml(String(problem.status))
  const title = escapeHtml(problem.title)
  const trace =
    typeof problem.traceId === 'string' && problem.traceId !== ''
      ? `<p class="trace">Trace id: <code>${escapeHtml(problem.traceId)}</code></p>`
      : ''
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${status} | ${title}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;color:#334155;background:#f8fafc}
main{text-align:center;padding:2rem}
h1{font-size:1.25rem;font-weight:500;margin:0}
h1 span{padding-right:1rem;margin-right:1rem;border-right:1px solid #cbd5e1}
.trace{margin-top:1.5rem;font-size:.8rem;color:#64748b}
</style>
</head>
<body>
<main>
<h1><span>${status}</span>${title}</h1>
${trace}
</main>
</body>
</html>
`
}

/**
 * The HTML page as a response: the error's own headers (a {@link StrutvaneError}'s `headers`,
 * such as `Retry-After`), then the page's content type, CSP and `no-store` on top, so an error's
 * headers can add to the page but never loosen its CSP or caching. `head` drops the body.
 *
 * @example
 * const response = errorPageResponse(problem, normalizeError(error), request.method === 'HEAD')
 */
export function errorPageResponse(problem: Problem, error: unknown, head: boolean): Response {
  const headers = new Headers(error instanceof StrutvaneError ? error.headers : {})
  headers.set('content-type', 'text/html; charset=utf-8')
  headers.set('content-security-policy', ERROR_PAGE_CSP)
  headers.set('cache-control', 'no-store')
  return new Response(head ? null : renderErrorPage(problem), { status: problem.status, headers })
}
