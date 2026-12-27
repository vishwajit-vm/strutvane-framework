/**
 * How a `DB_*` key's text becomes a value: one parser per kind of key, shared by every connection
 * setting (`config.ts`) and every engine-specific one (`mysql-public-key.ts`), so a key reads the
 * same way wherever it is defined.
 *
 * Every parser fails closed: a value it can't read is reported as an {@link EnvProblem} naming the
 * key (the caller throws them all at once as an `EnvValidationError`), never silently replaced by
 * the default. Problems never echo a secret or a file's contents.
 *
 * @module
 */
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { EnvProblem, EnvSource } from '../core/index.ts'

/**
 * A key's text, trimmed; `undefined` when it is unset or empty.
 *
 * @example
 * value({ DB_HOST: ' db ' }, 'DB_HOST') // 'db'
 */
export function value(env: EnvSource, key: string): string | undefined {
  const raw = env[key]?.trim()
  return raw === undefined || raw === '' ? undefined : raw
}

/**
 * `true`/`1` → true, `false`/`0` or empty → false, anything else is a problem (a typo must not
 * count as yes).
 *
 * @example
 * flag({ DB_QUERY_CANCEL: 'TRUE' }, 'DB_QUERY_CANCEL', problems) // true
 */
export function flag(env: EnvSource, key: string, problems: EnvProblem[]): boolean {
  const raw = value(env, key)?.toLowerCase()
  if (raw === undefined || raw === 'false' || raw === '0') return false
  if (raw === 'true' || raw === '1') return true
  problems.push({ key, message: 'must be true or false' })
  return false
}

/**
 * A whole-number key (`DB_MAX_CANCELS`, `DB_STATEMENT_TIMEOUT_MS`): empty → `undefined` (the
 * default), digits from 0 to `max` → that number, anything else is a problem (never silently the
 * default).
 *
 * @example
 * wholeNumberOf({ DB_MAX_CANCELS: '4' }, 'DB_MAX_CANCELS', 64, problems) // 4
 */
export function wholeNumberOf(
  env: EnvSource,
  key: string,
  max: number,
  problems: EnvProblem[],
): number | undefined {
  const raw = value(env, key)
  if (raw === undefined) return undefined
  const parsed = /^\d{1,9}$/.test(raw) ? Number(raw) : Number.NaN
  if (Number.isSafeInteger(parsed) && parsed <= max) return parsed
  problems.push({ key, message: `must be a whole number from 0 to ${String(max)}` })
  return undefined
}

/**
 * A key that names a file (`DB_SSL_CA`, `DB_SERVER_PUBLIC_KEY`): its text, read from a path
 * relative to the project root or absolute; `undefined` when the key is empty. A file that can't
 * be read is a problem: `cannot read the <what> file <path>`.
 *
 * @example
 * fileOf(env, 'DB_SSL_CA', root, 'CA certificate', problems) // the PEM text
 */
export function fileOf(
  env: EnvSource,
  key: string,
  root: string,
  what: string,
  problems: EnvProblem[],
): { readonly path: string; readonly text: string } | undefined {
  const path = value(env, key)
  if (path === undefined) return undefined
  try {
    return { path, text: readFileSync(isAbsolute(path) ? path : resolve(root, path), 'utf8') }
  } catch {
    problems.push({ key, message: `cannot read the ${what} file ${path}` })
    return undefined
  }
}
