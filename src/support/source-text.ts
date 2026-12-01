/**
 * Reading TypeScript source as text, without running it or loading a compiler (the TypeScript
 * compiler is a dev dependency, so it isn't there in an app at runtime).
 *
 * Why it exists: generators that check "is this already wired?" by searching a file's text are
 * fooled by comments (acceptance F-01, 2026-12-01: the skeleton's `routes/api.ts` *mentions*
 * `routes/resources.gen.ts` in a comment, so `migrate` thought it was linked and never linked it).
 * {@link withoutComments} blanks every comment, so a search only sees code.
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

/** Spaces for every character except line breaks. */
function blank(text: string): string {
  return text.replace(/[^\r\n]/g, ' ')
}

/** The index just past the string or template literal that opens at `start`. */
function literalEnd(source: string, start: number, quote: string): number {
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
