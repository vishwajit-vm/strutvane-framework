/**
 * A small, safe message formatter for `{param}` placeholders and ICU-style plurals.
 *
 * Supported syntax:
 * - `{name}`: the parameter value (numbers are formatted for the locale: `1,250.5`).
 * - `{count, plural, =0 {no items} one {# item} other {# items}}`: chooses a branch by exact
 *   value (`=n`) first, then by the locale's plural rules (`one`, `few`, `many`, …), then `other`.
 *   Inside a branch, `#` is the formatted number. Branches may contain placeholders and plurals.
 *
 * **Never throws and never evaluates code.** Message templates come from translation files that
 * may be edited by non-developers, so malformed syntax degrades to literal text (and is reported in
 * `malformed`). A missing parameter is left visible as `{name}` (and reported in `missing`), so a
 * mistake shows up in the UI instead of silently producing a half sentence.
 *
 * **Bounded cost.** Templates can come from places the app does not fully control (a translation
 * add-on, a mail template an editor wrote), so formatting must cost the same for a broken template
 * as for a correct one. Parsing is linear in the template length: at most
 * {@link MESSAGE_MAX_TEMPLATE_LENGTH} characters are parsed (a longer template is returned
 * unchanged and reported as malformed) and plurals nest at most {@link MESSAGE_MAX_DEPTH} levels
 * deep (a deeper `{` is literal text and reported as malformed). See "How parsing stays linear"
 * below for the reasoning.
 *
 * @module
 */

/** A value that can be substituted into a message. */
export type MessageParam = string | number | boolean

/** The result of formatting. */
export interface FormatResult {
  readonly text: string
  /** Parameter names that were referenced but not provided. */
  readonly missing: readonly string[]
  /** Whether the template contained syntax errors (rendered literally) or exceeded a limit. */
  readonly malformed: boolean
}

/**
 * The deepest plural nesting that is parsed. A `{` inside a branch at this depth is kept as literal
 * text and the result is reported as `malformed`. Real messages nest one or two levels; the limit
 * keeps the parser's work (and the renderer's recursion) bounded.
 */
export const MESSAGE_MAX_DEPTH = 8

/**
 * The longest template that is parsed, in UTF-16 code units. A longer template is returned
 * unchanged with `malformed: true`, so one oversized value can't make every request slow.
 */
export const MESSAGE_MAX_TEMPLATE_LENGTH = 10_000

const IDENT = /^[A-Za-z_][\w.-]*$/
const SELECTOR = /^(=\d+|zero|one|two|few|many|other)\s*\{/
/** How far a selector (`=123 {`, `other {`) may reach; matches the selector grammar above. */
const SELECTOR_WINDOW = 32
const WHITESPACE = /\s/

/*
 * How parsing stays linear
 * ------------------------
 * The grammar is ambiguous on purpose: a `{` that does not start a valid argument is literal text,
 * and parsing goes on right after it. A parser that tries each `{` and re-scans after a failure
 * repeats the same work for every enclosing argument that fails, so its cost grows with the
 * nesting depth multiplied over the template. This parser gives exactly the same results (the
 * previous parser is kept in the tests as a reference and compared on random templates) by
 * deciding each sub-problem once:
 *
 * - `at(p, d)`: the pieces from the special character at index `p` (a `{`, or inside a branch a
 *   `}` or `#`) to where a run at nesting depth `d` stops (the `}` closing its branch, or the end).
 * - `options(y, d)`: the plural options starting at the non-blank index `y` for a plural at depth
 *   `d`, up to and including the plural's closing `}`.
 *
 * Every answer depends only on answers at larger indexes (a branch, the rest of a run and the next
 * option all start further right), so they are computed once each from the end of the template to
 * its start, with no recursion: at most (depth limit + 1) × length answers, each in constant time
 * apart from reading a name or a type, and each name or type is read once per depth. Runs are
 * immutable linked lists, so a shared tail is stored once. Rendering walks only the parse that won,
 * whose pieces cover disjoint parts of the template.
 */

/** One parsed piece. Text is kept as a range of the template and sliced only when rendered. */
type Piece =
  | { readonly kind: 'text'; readonly from: number; readonly to: number }
  | { readonly kind: 'arg'; readonly name: string }
  | { readonly kind: 'pound' }
  | { readonly kind: 'plural'; readonly name: string; readonly options: OptionList | undefined }

/** A run of pieces as an immutable linked list; `piece === undefined` is the empty run. */
interface Run {
  readonly piece: Piece | undefined
  readonly rest: Run | undefined
  /** Where the run stopped: the index of the `}` closing its branch, or the template length. */
  readonly end: number
  /** Whether any piece in the run (or in a branch inside it) came from malformed syntax. */
  readonly malformed: boolean
}

/** Plural options in template order; a later duplicate selector wins, as in a `Map`. */
interface OptionList {
  readonly selector: string
  readonly branch: Run
  readonly rest: OptionList | undefined
}

/** A successfully parsed option list, up to and including the plural's closing `}`. */
interface Options {
  readonly list: OptionList | undefined
  /** The index after the plural's closing `}`. */
  readonly end: number
  readonly hasOther: boolean
  readonly malformed: boolean
}

/** The depth-independent part of an argument: its name, and for a plural where options start. */
type Head =
  | { readonly kind: 'arg'; readonly name: string; readonly end: number }
  | { readonly kind: 'plural'; readonly name: string; readonly optionsFrom: number }

const POUND: Piece = { kind: 'pound' }

/** Parse a template (at most {@link MESSAGE_MAX_TEMPLATE_LENGTH} long) into its top-level run. */
function parse(src: string): Run {
  const n = src.length
  const stride = n + 1
  // next*[i]: the first index >= i holding that character (n when there is none).
  const nextOpen = new Int32Array(stride)
  const nextClose = new Int32Array(stride)
  const nextComma = new Int32Array(stride)
  const nextSpecial = new Int32Array(stride) // `{`, `}` or `#`: the characters a branch stops at
  const nextNonBlank = new Int32Array(stride)
  nextOpen[n] = nextClose[n] = nextComma[n] = nextSpecial[n] = nextNonBlank[n] = n
  for (let i = n - 1; i >= 0; i--) {
    const ch = src[i]
    nextOpen[i] = ch === '{' ? i : (nextOpen[i + 1] ?? n)
    nextClose[i] = ch === '}' ? i : (nextClose[i + 1] ?? n)
    nextComma[i] = ch === ',' ? i : (nextComma[i + 1] ?? n)
    nextSpecial[i] = ch === '{' || ch === '}' || ch === '#' ? i : (nextSpecial[i + 1] ?? n)
    nextNonBlank[i] = WHITESPACE.test(ch ?? '') ? (nextNonBlank[i + 1] ?? n) : i
  }

  const atEnd: Run = { piece: undefined, rest: undefined, end: n, malformed: false }
  // Answers by depth × index. The fill order below guarantees an answer is present before it is
  // read; the `?? atEnd` / `?? undefined` fallbacks only satisfy the type checker.
  const runs: (Run | undefined)[] = new Array((MESSAGE_MAX_DEPTH + 1) * stride)
  const optionsAt: (Options | null | undefined)[] = new Array(MESSAGE_MAX_DEPTH * stride)
  const heads: (Head | null | undefined)[] = new Array(n)

  /** The run starting at any index `q` at depth `d`: leading text, then the answer at a special. */
  const runFrom = (q: number, d: number): Run => {
    const stop = (d === 0 ? nextOpen[q] : nextSpecial[q]) ?? n
    const tail = stop < n ? (runs[d * stride + stop] ?? atEnd) : atEnd
    if (stop === q) return tail
    return {
      piece: { kind: 'text', from: q, to: stop },
      rest: tail,
      end: tail.end,
      malformed: tail.malformed,
    }
  }

  /** The option list starting at index `x` (blanks skipped), or `null` when it is malformed. */
  const optionsFrom = (x: number, d: number): Options | null => {
    const y = nextNonBlank[x] ?? n
    return y < n ? (optionsAt[d * stride + y] ?? null) : null
  }

  /** Name and type of the argument opening at `p`, or `null` when it can't be an argument. */
  const readHead = (p: number): Head | null => {
    const close = nextClose[p + 1] ?? n
    if (close === n) return null
    const comma = nextComma[p + 1] ?? n
    // A `{` before the name ends can never be part of an identifier. Checking it first also means
    // each name is read by at most one `{`, which keeps the total reading linear.
    if ((nextOpen[p + 1] ?? n) < Math.min(comma, close)) return null
    if (comma > close) {
      const name = src.slice(p + 1, close).trim()
      return IDENT.test(name) ? { kind: 'arg', name, end: close + 1 } : null
    }
    const name = src.slice(p + 1, comma).trim()
    if (!IDENT.test(name)) return null
    const typeEnd = nextComma[comma + 1] ?? n
    if (typeEnd === n || src.slice(comma + 1, typeEnd).trim() !== 'plural') return null
    return { kind: 'plural', name, optionsFrom: typeEnd + 1 }
  }

  /** The argument opening at `p` at depth `d` (`d` < the depth limit), or undefined. */
  const argumentAt = (
    p: number,
    d: number,
  ): { readonly piece: Piece; readonly end: number; readonly malformed: boolean } | undefined => {
    const head = heads[p]
    if (!head) return undefined
    if (head.kind === 'arg') return { piece: head, end: head.end, malformed: false }
    const options = optionsFrom(head.optionsFrom, d)
    if (options === null || !options.hasOther) return undefined
    return {
      piece: { kind: 'plural', name: head.name, options: options.list },
      end: options.end,
      malformed: options.malformed,
    }
  }

  /** The option list at non-blank index `y` for a plural at depth `d`, or `null`. */
  const computeOptions = (y: number, d: number): Options | null => {
    if (src[y] === '}') return { list: undefined, end: y + 1, hasOther: false, malformed: false }
    const match = SELECTOR.exec(src.slice(y, y + SELECTOR_WINDOW))
    const selector = match?.[1]
    if (match === null || selector === undefined) return null
    const branch = runFrom(y + match[0].length, d + 1)
    if (branch.end >= n) return null // the branch never closed
    const next = optionsFrom(branch.end + 1, d)
    if (next === null) return null
    return {
      list: { selector, branch, rest: next.list },
      end: next.end,
      hasOther: next.hasOther || selector === 'other',
      malformed: next.malformed || branch.malformed,
    }
  }

  /** The run from the special character at `p` at depth `d`. */
  const computeRun = (p: number, d: number): Run => {
    const ch = src[p]
    if (d > 0 && ch === '}') return { piece: undefined, rest: undefined, end: p, malformed: false }
    if (d > 0 && ch === '#') {
      const rest = runFrom(p + 1, d)
      return { piece: POUND, rest, end: rest.end, malformed: rest.malformed }
    }
    // A `{`: an argument, or (malformed, or nested too deep) a literal brace.
    const arg = d < MESSAGE_MAX_DEPTH ? argumentAt(p, d) : undefined
    if (arg) {
      const rest = runFrom(arg.end, d)
      return { piece: arg.piece, rest, end: rest.end, malformed: arg.malformed || rest.malformed }
    }
    const rest = runFrom(p + 1, d)
    return { piece: { kind: 'text', from: p, to: p + 1 }, rest, end: rest.end, malformed: true }
  }

  for (let p = n - 1; p >= 0; p--) {
    const ch = src[p]
    if (ch === '{') heads[p] = readHead(p)
    const blank = (nextNonBlank[p] ?? n) !== p
    for (let d = 0; d <= MESSAGE_MAX_DEPTH; d++) {
      if (d < MESSAGE_MAX_DEPTH && !blank) optionsAt[d * stride + p] = computeOptions(p, d)
      if (ch === '{' || (d > 0 && (ch === '}' || ch === '#'))) {
        runs[d * stride + p] = computeRun(p, d)
      }
    }
  }
  return runFrom(0, 0)
}

/** The branch for `selector`; the last one wins when a selector is repeated. */
function findOption(list: OptionList | undefined, selector: string): Run | undefined {
  let found: Run | undefined
  for (let option = list; option !== undefined; option = option.rest) {
    if (option.selector === selector) found = option.branch
  }
  return found
}

/**
 * Number formatting and plural rules for one locale. The Intl objects are built on first use and
 * reused for the rest of one formatMessage call, because building them is the costly part of
 * rendering a message with many numbers. An invalid locale falls back to English.
 */
class LocaleRules {
  readonly #locale: string
  #number: Intl.NumberFormat | undefined
  #plural: Intl.PluralRules | undefined

  constructor(locale: string) {
    this.#locale = locale
  }

  number(value: number): string {
    this.#number ??= orEnglish(
      () => new Intl.NumberFormat(this.#locale),
      () => new Intl.NumberFormat('en'),
    )
    return this.#number.format(value)
  }

  plural(value: number): string {
    this.#plural ??= orEnglish(
      () => new Intl.PluralRules(this.#locale),
      () => new Intl.PluralRules('en'),
    )
    return this.#plural.select(value)
  }
}

/** `build()`, or `english()` when the locale is not valid (Intl constructors throw a RangeError). */
function orEnglish<T>(build: () => T, english: () => T): T {
  try {
    return build()
  } catch {
    return english()
  }
}

function render(
  src: string,
  run: Run | undefined,
  params: Readonly<Record<string, MessageParam | undefined>>,
  rules: LocaleRules,
  missing: Set<string>,
  pound: string | undefined,
): string {
  let out = ''
  for (let cell = run; cell?.piece !== undefined; cell = cell.rest) {
    const node = cell.piece
    switch (node.kind) {
      case 'text':
        out += src.slice(node.from, node.to)
        break
      case 'pound':
        out += pound ?? '#'
        break
      case 'arg': {
        // Own params only: `{constructor}` must render as missing, not as an inherited function.
        const value = Object.hasOwn(params, node.name) ? params[node.name] : undefined
        if (value === undefined) {
          missing.add(node.name)
          out += `{${node.name}}`
        } else {
          out += typeof value === 'number' ? rules.number(value) : String(value)
        }
        break
      }
      case 'plural': {
        const raw = Object.hasOwn(params, node.name) ? params[node.name] : undefined
        const value = typeof raw === 'number' ? raw : Number(raw)
        if (raw === undefined || !Number.isFinite(value)) missing.add(node.name)
        const n = Number.isFinite(value) ? value : 0
        const branch =
          findOption(node.options, `=${n}`) ??
          findOption(node.options, rules.plural(n)) ??
          findOption(node.options, 'other')
        // Recursion is bounded by MESSAGE_MAX_DEPTH: plurals nest no deeper than that.
        out += render(src, branch, params, rules, missing, rules.number(n))
        break
      }
    }
  }
  return out
}

/**
 * Format a message template. Never throws.
 *
 * Cost is linear in the template length whatever the template contains, and templates longer
 * than {@link MESSAGE_MAX_TEMPLATE_LENGTH} are returned unchanged with `malformed: true`.
 *
 * @example
 * formatMessage('{n, plural, one {# file} other {# files}}', { n: 3 }).text // '3 files'
 */
export function formatMessage(
  template: string,
  params: Readonly<Record<string, MessageParam | undefined>> = {},
  locale = 'en',
): FormatResult {
  const source = typeof template === 'string' ? template : String(template)
  if (source.length > MESSAGE_MAX_TEMPLATE_LENGTH) {
    return { text: source, missing: [], malformed: true }
  }
  // No `{` means no placeholders: the template is its own text (`}` and `#` are literal at the top).
  if (!source.includes('{')) return { text: source, missing: [], malformed: false }
  const run = parse(source)
  const missing = new Set<string>()
  const text = render(source, run, params, new LocaleRules(locale), missing, undefined)
  return { text, missing: [...missing], malformed: run.malformed }
}
