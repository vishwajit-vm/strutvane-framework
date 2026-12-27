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
import { closeSync, constants, fstatSync, openSync, readSync, type Stats, statSync } from 'node:fs'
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
 * relative to the project root or absolute; `undefined` when the key is empty.
 *
 * The file must be a regular file of at most `maxBytes` bytes, checked on the opened descriptor
 * before anything is read, and only that many bytes are read: a directory, a device, a pipe or an
 * oversized file is a problem naming the key, never a hang or a large allocation. The path is
 * opened non-blocking where the platform supports it, so a pipe can't stall the open itself.
 * Problems: `cannot read the <what> file <path>`, `<path> is not a regular file`,
 * `<path> is larger than <limit>`.
 *
 * @example
 * fileOf(env, 'DB_SSL_CA', root, { what: 'CA certificate', maxBytes: 1_048_576 }, problems)
 */
export function fileOf(
  env: EnvSource,
  key: string,
  root: string,
  limits: { readonly what: string; readonly maxBytes: number },
  problems: EnvProblem[],
): { readonly path: string; readonly text: string } | undefined {
  const path = value(env, key)
  if (path === undefined) return undefined
  const absolute = isAbsolute(path) ? path : resolve(root, path)
  const problem = (message: string): undefined => {
    problems.push({ key, message })
    return undefined
  }
  // Checked before opening too: opening a pipe for reading can wait for a writer.
  let before: Stats
  try {
    before = statSync(absolute)
  } catch {
    return problem(`cannot read the ${limits.what} file ${path}`)
  }
  if (!before.isFile()) return problem(`${path} is not a regular file`)
  let descriptor: number
  try {
    descriptor = openSync(absolute, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  } catch {
    return problem(`cannot read the ${limits.what} file ${path}`)
  }
  try {
    // The descriptor is what is read: checked again, so a swap after the first check is caught.
    const opened = fstatSync(descriptor)
    if (!opened.isFile()) return problem(`${path} is not a regular file`)
    if (opened.size > limits.maxBytes)
      return problem(`${path} is larger than ${sizeText(limits.maxBytes)}`)
    const buffer = Buffer.alloc(opened.size)
    let filled = 0
    while (filled < buffer.length) {
      const read = readSync(descriptor, buffer, filled, buffer.length - filled, filled)
      if (read === 0) break
      filled += read
    }
    return { path, text: buffer.subarray(0, filled).toString('utf8') }
  } catch {
    return problem(`cannot read the ${limits.what} file ${path}`)
  } finally {
    closeSync(descriptor)
  }
}

/** `16384` → `16 KiB`, `1048576` → `1 MiB`. */
function sizeText(bytes: number): string {
  return bytes >= 1_048_576 && bytes % 1_048_576 === 0
    ? `${String(bytes / 1_048_576)} MiB`
    : `${String(Math.ceil(bytes / 1024))} KiB`
}
