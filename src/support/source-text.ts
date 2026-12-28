/**
 * Reading TypeScript source as text, without running it or loading a compiler (the TypeScript
 * compiler is a dev dependency, so it isn't there in an app at runtime).
 *
 * Why it exists: generators that check "is this already wired?" by searching a file's text are
 * fooled by comments (acceptance F-01, 2026-12-01: the skeleton's `routes/api.ts` *mentions*
 * `routes/resources.gen.ts` in a comment, so `migrate` thought it was linked and never linked it).
 * {@link withoutComments} blanks every comment, so a search only sees code.
 *
 * **A shared leaf:** like `lazy.ts`, this file imports nothing (not even Node built-ins), so every
 * layer may use it: the framework's generators, the console and devkit (`readAppTenancy`, RFC-0029
 * §2) read source text with the same rules instead of keeping copies that drift.
 * `test/support/source-text.test.ts` fails if it ever imports anything.
 *
 * @module
 */

/**
 * The source with every `//` and `/* … *\/` comment replaced by spaces (newlines kept, so line
 * numbers and offsets still match). String and template literals are kept as they are, and
 * comment markers inside them are not comments. A regular-expression literal is not recognised;
 * a `//` inside one is treated as a comment, which can only make a search miss code, never invent it.
 *
 * @example
 * withoutComments("// import x from './a'\nconst a = '//not a comment'")
 * // "                        \nconst a = '//not a comment'"
 */
export function withoutComments(source: string): string {
  let out = ''
  let index = 0
  const length = source.length
  while (index < length) {
    const char = source[index] ?? ''
    const next = source[index + 1] ?? ''
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index)
      const stop = end === -1 ? length : end
      out += ' '.repeat(stop - index)
      index = stop
      continue
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      const stop = end === -1 ? length : end + 2
      out += blank(source.slice(index, stop))
      index = stop
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      const stop = literalEnd(source, index, char)
      out += source.slice(index, stop)
      index = stop
      continue
    }
    out += char
    index += 1
  }
  return out
}

/**
 * The source with the **contents** of every string and template literal replaced by spaces (the
 * quotes and line breaks kept, so offsets still match). Run it after {@link withoutComments} to
 * search code only: text such as `'export default { … }'` inside a string is then invisible.
 *
 * Like {@link withoutComments}, a regular-expression literal is not recognised. A quote inside
 * one can make a later stretch of code look like a string, so a caller that must not answer
 * "absent" by mistake should also check the unblanked text (`readAppTenancy` does).
 *
 * @example
 * withoutStrings("const a = 'export default {}'") // "const a = '                 '"
 */
export function withoutStrings(source: string): string {
  let out = ''
  let index = 0
  while (index < source.length) {
    const char = source[index] ?? ''
    if (char === "'" || char === '"' || char === '`') {
      const stop = literalEnd(source, index, char)
      const inner = source.slice(index + 1, stop - 1)
      const closed = source[stop - 1] === char && stop - 1 > index
      out += closed
        ? `${char}${blank(inner)}${char}`
        : `${char}${blank(source.slice(index + 1, stop))}`
      index = stop
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** Spaces for every character except line breaks. */
function blank(text: string): string {
  return text.replace(/[^\r\n]/g, ' ')
}

/**
 * The index just past the string or template literal that opens at `start` (`source[start]` is
 * the quote). Escapes are skipped; an unterminated `'…'` or `"…"` ends at the line break.
 *
 * @example
 * literalEnd("a = 'x' + y", 4, "'") // 7
 */
export function literalEnd(source: string, start: number, quote: string): number {
  let index = start + 1
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === quote) return index + 1
    // An unterminated '…' or "…" ends at the line break (a syntax error the compiler reports).
    if (quote !== '`' && char === '\n') return index
    index += 1
  }
  return source.length
}
