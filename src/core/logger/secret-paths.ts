/**
 * Secret path segments: parts of a URL path that are themselves a secret, such as the token in a
 * mailed team invitation link (`/team-invitations/<token>`). A package registers the shape of such
 * paths once, and from then on every log record, the developer error page and the framework's
 * problem `instance` show the segment as `{token}` instead of its value (framework#56).
 *
 * Why a registry and not a pattern rule in `redact-patterns.ts`: the built-in rules recognise a
 * secret by its look (a JWT, a `password=`), but a path token looks like any other id. Only the
 * package that owns the route knows which segment is secret, so it says so here.
 *
 * Why process-wide, like `registerSensitiveKeys`: core's fallback logger, the logging pipeline and
 * the error page must all hide the same segments, whichever was created first. The registry only
 * grows, so a registration can never make anything reveal more.
 *
 * How a path is matched (each rule fails closed: when in doubt, more is hidden, never less):
 * - Text is read in runs separated by whitespace, quotes, `<`, `>`, a backtick, `?` and `#`; a run
 *   containing `/`, `\` or `%` is treated as a path. A rule matches anywhere in it, so the prefix
 *   an app mounts a package under (`/api/auth/…`) does not matter, and so does a full URL.
 * - Segments are compared percent-decoded (`team%2Dinvitations` is `team-invitations`, as the
 *   router sees it) and case-insensitively. A decoded `/` or `\` (`%2F`, `%5C`) splits a segment,
 *   `\` is a separator like `/` (the WHATWG URL parser treats it so), empty segments (`//`) are
 *   skipped, and `.` / `..` are also resolved as a URL would: a path is matched both as written
 *   and resolved, and either match hides the segment.
 * - Every position is tried against the original text, so a repeated segment
 *   (`/team-invitations/team-invitations/<token>`) cannot shift the match off the secret.
 * - A secret segment is replaced whole, even if it holds more than the secret (`abc%2Fdef`).
 * - `except` values (real routes such as `accept`) are compared exactly, case and encoding
 *   included: anything else in that place is treated as a secret.
 * - Linear time in the length of the text: no regular expression with backtracking, and rules are
 *   looked up by one literal segment per position.
 *
 * @module
 */

/**
 * One secret path rule.
 *
 * @example
 * const rule: SecretPathRule = { pattern: 'team-invitations/{token}', except: ['accept'] }
 */
export interface SecretPathRule {
  /**
   * Path segments, separated by `/`: literal segments match as written, and each `{name}` marks
   * a secret segment, shown as `{name}`. At least one literal segment and one `{name}` are needed,
   * at most 16 segments. Leading and trailing slashes are ignored.
   */
  readonly pattern: string
  /**
   * Values of a secret segment that are real routes, not secrets (`accept` in
   * `/team-invitations/accept`). Compared exactly (case and encoding included).
   */
  readonly except?: readonly string[]
}

/** The most rules a process may register (a guard against a registration in a loop). */
export const MAX_SECRET_PATH_RULES = 1000
/** The most segments in one pattern. */
const MAX_PATTERN_SEGMENTS = 16
/** The longest literal segment or `except` value. */
const MAX_SEGMENT_LENGTH = 100
/** The most `except` values in one rule. */
const MAX_EXCEPT = 32
/** How many times a segment is percent-decoded at most (`%252F` → `%2F` → `/`). */
const MAX_DECODE_ROUNDS = 3

const PLACEHOLDER = /^\{([A-Za-z][A-Za-z0-9_]{0,63})\}$/
/** Characters a literal segment may not contain (they would never match a single segment). */
const BAD_LITERAL = /[\s/\\{}?#*%]/

type Part = { readonly literal: string } | { readonly name: string }

interface CompiledRule {
  readonly parts: readonly Part[]
  readonly except: ReadonlySet<string>
}

/** Each rule is indexed by its first literal segment and that segment's offset in the rule. */
interface IndexEntry {
  readonly rule: CompiledRule
  readonly offset: number
}

const state: { readonly keys: Set<string>; readonly index: Map<string, IndexEntry[]> } = {
  keys: new Set<string>(),
  index: new Map<string, IndexEntry[]>(),
}

/**
 * Register path segments that are secrets, for every logger and error page in the process. From
 * then on, a matching segment in any logged text is written as `{name}`: a log file is read by
 * many people and tools, and a one-time link token found there is as good as the link itself.
 *
 * Call it once at boot, from the provider of the package that owns the route. Registering the same
 * rule twice is harmless. Strings are shorthand for `{ pattern }`.
 *
 * Reverse proxies and load balancers write their own access logs, which the framework never sees:
 * apply the same rule there (`docs/logging.md`, "Secret path segments").
 *
 * @throws TypeError when a rule is malformed (the message says how to fix it)
 * @throws RangeError when more than {@link MAX_SECRET_PATH_RULES} rules would be registered
 *
 * @example
 * registerSecretPathSegments([
 *   { pattern: 'team-invitations/{token}', except: ['accept'] },
 *   'reset-password/{token}',
 * ])
 * // Log.info('Opened', { url: '/api/auth/team-invitations/9f3c…' })
 * // → {"url":"/api/auth/team-invitations/{token}"}
 */
export function registerSecretPathSegments(rules: readonly (string | SecretPathRule)[]): void {
  if (!Array.isArray(rules))
    throw new TypeError(
      'registerSecretPathSegments: pass an array of rules, e.g. ["team-invitations/{token}"]',
    )
  const fresh = new Map<string, CompiledRule>()
  for (const rule of rules) {
    const compiled = compileRule(rule)
    const key = ruleKey(compiled)
    if (!state.keys.has(key)) fresh.set(key, compiled)
  }
  if (fresh.size === 0) return
  if (state.keys.size + fresh.size > MAX_SECRET_PATH_RULES)
    throw new RangeError(
      `registerSecretPathSegments: at most ${MAX_SECRET_PATH_RULES} rules can be registered`,
    )
  for (const [key, rule] of fresh) {
    state.keys.add(key)
    const offset = rule.parts.findIndex((part) => 'literal' in part)
    const first = rule.parts[offset]
    // compileRule guarantees a literal; the guard keeps the type checker honest.
    if (first === undefined || !('literal' in first)) continue
    const entries = state.index.get(first.literal) ?? []
    entries.push({ rule, offset })
    state.index.set(first.literal, entries)
  }
}

/**
 * Whether any secret path rule is registered (a cheap check before reading text).
 *
 * @example
 * if (hasSecretPathRules()) text = redactSecretPaths(text)
 */
export function hasSecretPathRules(): boolean {
  return state.keys.size > 0
}

/**
 * Replace every registered secret path segment in `text` with `{name}`. Works on a bare path, a
 * full URL or free text that contains paths. Text without a registered rule comes back unchanged.
 *
 * @example
 * // after registerSecretPathSegments([{ pattern: 'team-invitations/{token}', except: ['accept'] }])
 * redactSecretPaths('/api/auth/team-invitations/9f3c') // '/api/auth/team-invitations/{token}'
 * redactSecretPaths('/api/auth/team-invitations/accept') // unchanged
 * redactSecretPaths('GET https://app.test/team-invitations/9f3c?x=1 500')
 * // 'GET https://app.test/team-invitations/{token}?x=1 500'
 */
export function redactSecretPaths(text: string): string {
  if (state.keys.size === 0 || typeof text !== 'string' || !mayHoldPath(text)) return text
  let out = ''
  let changed = false
  let start = 0
  for (let i = 0; i <= text.length; i++) {
    if (i < text.length && !isRunDelimiter(text.charCodeAt(i))) continue
    if (i > start) {
      const run = text.slice(start, i)
      const redacted = mayHoldPath(run) ? redactRun(run) : run
      if (redacted !== run) changed = true
      out += redacted
    }
    if (i < text.length) out += text[i]
    start = i + 1
  }
  return changed ? out : text
}

/** A path needs a separator, or an encoded one. */
function mayHoldPath(text: string): boolean {
  return text.includes('/') || text.includes('\\') || text.includes('%')
}

/** Whitespace, quotes, `<`, `>`, a backtick, `?` and `#` end a run of path text. */
function isRunDelimiter(code: number): boolean {
  return (
    code <= 0x20 ||
    code === 0x22 || // "
    code === 0x27 || // '
    code === 0x3c || // <
    code === 0x3e || // >
    code === 0x60 || // `
    code === 0x3f || // ?
    code === 0x23 || // #
    code === 0x7f ||
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x2028 ||
    code === 0x2029
  )
}

/** One segment as the matcher sees it. */
interface Logical {
  /** Decoded and lower-cased. */
  readonly text: string
  /** The raw segment it came from (an index into the run's raw segments). */
  readonly raw: number
  /** True when the raw segment is this one logical segment, unencoded (for `except`). */
  readonly exact: boolean
}

/** Redact one run of path text: split, match as written and resolved, rebuild. */
function redactRun(run: string): string {
  const raws: string[] = []
  const separators: string[] = []
  let from = 0
  for (let i = 0; i < run.length; i++) {
    const c = run[i]
    if (c === '/' || c === '\\') {
      raws.push(run.slice(from, i))
      separators.push(c)
      from = i + 1
    }
  }
  raws.push(run.slice(from))

  const logical: Logical[] = []
  let dots = false
  for (let r = 0; r < raws.length; r++) {
    const raw = raws[r] ?? ''
    if (raw === '') continue
    const decoded = percentDecode(raw)
    const pieces = decoded.split(/[/\\]/)
    const exact = pieces.length === 1 && decoded === raw
    for (const piece of pieces) {
      if (piece === '') continue
      if (piece === '.' || piece === '..') dots = true
      logical.push({ text: piece.toLowerCase(), raw: r, exact })
    }
  }
  if (logical.length === 0) return run

  const hidden = new Map<number, string>()
  match(logical, raws, hidden)
  if (dots) match(resolveDots(logical), raws, hidden)
  if (hidden.size === 0) return run

  let out = ''
  for (let r = 0; r < raws.length; r++) {
    out += hidden.get(r) ?? raws[r] ?? ''
    if (r < separators.length) out += separators[r] ?? ''
  }
  return out
}

/** Mark every secret segment of `seq` in `hidden` (raw index → `{name}`; the first name wins). */
function match(
  seq: readonly Logical[],
  raws: readonly string[],
  hidden: Map<number, string>,
): void {
  for (let p = 0; p < seq.length; p++) {
    const entries = state.index.get(seq[p]?.text ?? '')
    if (entries === undefined) continue
    for (const { rule, offset } of entries) {
      const start = p - offset
      if (start < 0 || start + rule.parts.length > seq.length) continue
      const secrets: Array<readonly [number, string]> = []
      let ok = true
      for (let j = 0; j < rule.parts.length && ok; j++) {
        const part = rule.parts[j]
        const seg = seq[start + j]
        if (part === undefined || seg === undefined) ok = false
        else if ('literal' in part) ok = seg.text === part.literal
        else if (seg.exact && rule.except.has(raws[seg.raw] ?? '')) ok = false
        else secrets.push([seg.raw, `{${part.name}}`])
      }
      if (!ok) continue
      for (const [raw, label] of secrets) if (!hidden.has(raw)) hidden.set(raw, label)
    }
  }
}

/** The path as a URL parser resolves it: `.` dropped, `..` removes the segment before it. */
function resolveDots(seq: readonly Logical[]): Logical[] {
  const out: Logical[] = []
  for (const seg of seq) {
    if (seg.text === '.') continue
    if (seg.text === '..') out.pop()
    else out.push(seg)
  }
  return out
}

/**
 * Decode `%XX` runs as a router would, leaving malformed ones as written (never throws), up to
 * {@link MAX_DECODE_ROUNDS} times so a double-encoded separator is found too. Linear per round.
 */
function percentDecode(raw: string): string {
  let current = raw
  for (let round = 0; round < MAX_DECODE_ROUNDS && current.includes('%'); round++) {
    const next = current.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run)
      } catch {
        return run
      }
    })
    if (next === current) break
    current = next
  }
  return current
}

function compileRule(input: unknown): CompiledRule {
  const rule = typeof input === 'string' ? { pattern: input } : input
  if (typeof rule !== 'object' || rule === null)
    throw new TypeError(
      'registerSecretPathSegments: each rule is a pattern string or { pattern, except }',
    )
  const { pattern, except } = rule as { readonly pattern?: unknown; readonly except?: unknown }
  if (typeof pattern !== 'string' || pattern.length > 1000)
    throw new TypeError(
      'registerSecretPathSegments: pattern must be a string such as "team-invitations/{token}"',
    )
  const segments = pattern.replace(/^\/+|\/+$/g, '').split('/')
  const where = `registerSecretPathSegments: "${pattern.slice(0, 200)}"`
  if (segments.length > MAX_PATTERN_SEGMENTS)
    throw new TypeError(`${where} has more than ${MAX_PATTERN_SEGMENTS} segments`)
  const parts: Part[] = []
  for (const segment of segments) {
    const placeholder = PLACEHOLDER.exec(segment)
    if (placeholder?.[1] !== undefined) {
      parts.push({ name: placeholder[1] })
      continue
    }
    if (
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      segment.length > MAX_SEGMENT_LENGTH ||
      BAD_LITERAL.test(segment)
    )
      throw new TypeError(
        `${where}: "${segment.slice(0, 100)}" is not a valid segment; use plain path segments and {name} for the secret, e.g. "team-invitations/{token}"`,
      )
    parts.push({ literal: segment.toLowerCase() })
  }
  if (!parts.some((part) => 'name' in part))
    throw new TypeError(`${where} has no secret segment; mark it with {name}, e.g. {token}`)
  // A rule of placeholders only would hide every segment of every path in every log.
  if (!parts.some((part) => 'literal' in part))
    throw new TypeError(
      `${where} needs at least one literal segment to anchor it, e.g. "team-invitations/{token}"`,
    )
  const values = except === undefined ? [] : except
  if (!Array.isArray(values) || values.length > MAX_EXCEPT)
    throw new TypeError(`${where}: except must be an array of at most ${MAX_EXCEPT} strings`)
  for (const value of values)
    if (
      typeof value !== 'string' ||
      value === '' ||
      value.length > MAX_SEGMENT_LENGTH ||
      /[/\\]/.test(value)
    )
      throw new TypeError(
        `${where}: each except value must be one plain segment such as "accept" (no slashes)`,
      )
  return { parts, except: new Set(values as string[]) }
}

/** A canonical form, so the same rule registered twice is stored once. */
function ruleKey(rule: CompiledRule): string {
  const parts = rule.parts.map((part) => ('literal' in part ? part.literal : `{${part.name}}`))
  return `${parts.join('/')}\u0000${[...rule.except].sort().join('\u0000')}`
}
