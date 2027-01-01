/**
 * Redact a string, then cut it to a maximum length: the one order that can't leak part of a
 * secret. Shared by core's fallback logger (`serialize.ts`) and the logging pipeline
 * (`src/logging/redact.ts`, `sink.ts`), so every place that bounds logged text does it the same way.
 *
 * Why this order: the secret patterns (`redact-patterns.ts`) recognise a secret by its whole shape:
 * a URL password ends at its `@`, a Bearer token needs 8 characters, a JWT needs its two dots. Cut
 * first, and a secret that crosses the cut loses the part that makes it recognisable, so its first
 * half is written out as plain text. Redacting first replaces it with a marker before any cut.
 *
 * The cost, and the guard: every built-in pattern is linear in the length of its input (checked
 * on 10 MB hostile strings, 2026-12-27), but not free: up to about 1.5 s per 10 MB string on a
 * laptop, and a few patterns exhaust the regex stack on inputs that large.
 * So only a bounded **window** is redacted: the first `maxLength + REDACT_LOOKAHEAD` characters.
 * Everything after the window is dropped unread, as it was before. A secret shorter than the
 * lookahead that starts before the cut ends inside the window, so it is redacted whole; one that
 * starts past the cut is dropped. The only secrets that could still lose their tail are ones longer
 * than the lookahead itself (64 KiB) whose rule needs an end marker (a URL password needs its `@`);
 * PEM keys are matched even when cut off.
 *
 * Internal to the framework (not exported by any entry point).
 *
 * @module
 */
import { DEFAULT_PATTERN_OPTIONS, type PatternOptions, redactPatterns } from './redact-patterns.ts'

/**
 * How far past the cut redaction still reads (64 KiB): longer than any realistic token, URL or key,
 * and small enough that a hostile string costs a few milliseconds.
 */
export const REDACT_LOOKAHEAD = 65_536

/** Every redaction marker starts with this (`[REDACTED]`, `[REDACTED:jwt]`, …). */
const MARKER_OPEN = '[REDACTED'

/** Longer than the longest built-in marker (`[REDACTED:private-key]`, 22 characters). */
const MAX_MARKER_LENGTH = 32

/** The default truncation note: how many characters were dropped. */
export const truncationNote = (dropped: number): string => `…[truncated ${dropped} chars]`

/**
 * Redact `value`, then keep at most `maxLength` characters of the redacted text, followed by
 * `note(dropped)` when anything was dropped. A cut never splits a redaction marker: it moves back
 * to the marker's start.
 *
 * @example
 * redactThenTruncate(`${'x'.repeat(8_180)} postgres://app:pw@db`, 8_192) // trufflehog:ignore
 * // 'xxx… postgres://…[truncated 17 chars]': the password never appears, though it crossed the cut
 */
export function redactThenTruncate(
  value: string,
  maxLength: number,
  options: PatternOptions = DEFAULT_PATTERN_OPTIONS,
  note: (dropped: number) => string = truncationNote,
): string {
  const windowEnd = maxLength + REDACT_LOOKAHEAD
  const window = value.length > windowEnd ? value.slice(0, windowEnd) : value
  const redacted = redactPatterns(window, options)
  const unread = value.length - window.length
  if (redacted.length <= maxLength && unread === 0) return redacted
  const cut = cutOutsideMarker(redacted, maxLength)
  return `${redacted.slice(0, cut)}${note(redacted.length - cut + unread)}`
}

/**
 * The cut position for `text` at `max`, moved back to the start of a redaction marker that the
 * cut would otherwise split (`[REDAC…`): a half marker reads like a mangled value.
 */
function cutOutsideMarker(text: string, max: number): number {
  if (max >= text.length) return text.length
  const open = text.lastIndexOf(MARKER_OPEN, max - 1)
  if (open === -1 || open < max - MAX_MARKER_LENGTH) return max
  const close = text.indexOf(']', open)
  return close !== -1 && close < max ? max : open
}
