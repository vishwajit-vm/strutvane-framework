/**
 * Constant-time comparison of a presented secret with the expected one (RFC-0042 K1).
 *
 * Why it lives in the framework: observability compares its metrics token in constant time with
 * its own code, and RFC-0026 gives inspector and log-viewer the same kind of token. Three copies of
 * a security check drift; one is reviewed and tested once.
 *
 * Why hash first: `timingSafeEqual` throws on buffers of different lengths, and the usual
 * `a.length === b.length && timingSafeEqual(a, b)` returns early on a length mismatch, which tells
 * an attacker the secret's length. Comparing the SHA-256 digests of both values always compares 32
 * bytes against 32 bytes, so the time taken depends on neither value's length nor content.
 *
 * Only Node built-ins: `/core` may use `node:crypto` (as `uuid.ts` does) and imports nothing of
 * the framework.
 *
 * @module
 */
import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * Compare a presented secret (a header, a query parameter, a cookie) with the expected one, in
 * constant time.
 *
 * Answers `false`, never throws, when:
 * - `presented` is not a string (a missing header, an array of values, a number);
 * - `expected` is empty (or not a string at run time): an unset token never matches, so a
 *   forgotten `.env` value can't open an endpoint to everyone who sends an empty header;
 * - either string is not well-formed UTF-16 (a lone surrogate). UTF-8 encoding would turn every
 *   lone surrogate into the same replacement character, so two different strings would hash
 *   alike; refusing them keeps "equal digests" meaning "equal strings".
 *
 * For equal-length MACs computed by the framework itself (signed URLs, job signatures),
 * `timingSafeEqual` directly is enough; use this for secrets a person or a client presents.
 *
 * @param presented - what the client sent; any value, checked here.
 * @param expected - the configured secret (from `.env`).
 * @returns `true` only when both are well-formed, non-empty strings with the same content.
 *
 * @example
 * import { compareSecret } from '@strutvane/framework/core'
 *
 * const token = ctx.req.header('authorization')?.replace(/^Bearer /, '')
 * if (!compareSecret(token, app.env('METRICS_TOKEN') ?? '')) return ctx.json({}, 401)
 */
export function compareSecret(presented: unknown, expected: string): boolean {
  if (typeof presented !== 'string' || typeof expected !== 'string' || expected === '') return false
  if (!presented.isWellFormed() || !expected.isWellFormed()) return false
  return timingSafeEqual(digest(presented), digest(expected))
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}
