/**
 * Write a fresh secret over one key of the app's `.env` (RFC-0042 K1).
 *
 * Why this exists next to the env editor: the installer's `InstallEnv.add` **never** overwrites a
 * key, on purpose (a developer's local values always win). But a command such as
 * `inspector:token` or `log-viewer:token` exists precisely to replace a token, and each package
 * writing its own `.env` editor would mean several copies of file-safety code around the one file
 * that holds every secret of the app. So the replacement lives here, once, with these rules:
 *
 * - The key must be UPPER_SNAKE_CASE (`invalid_env_key`); the value is `bytes` of random entropy
 *   (16–128, default 32), base64url, so it never needs quoting.
 * - `.env` must be a regular file with one hard link, not a symbolic link (`unsafe_env_path`):
 *   writing through a link would change whatever file it points at, and the read goes through
 *   the shared `safe-file.ts` checks (`O_NOFOLLOW` on POSIX).
 * - A missing `.env` is refused (`file_not_found`) unless `create: true`, so a production
 *   container that gets its secrets from the environment never gains a secrets file by accident.
 * - The write is atomic: a temporary file in the same folder (created exclusively, with the old
 *   file's mode, or `0o600` for a new one), then a rename over `.env`. A failure leaves the old
 *   file untouched and removes the temporary file. On Windows a rename can fail with `EPERM` while
 *   a dev watcher or a scanner holds the file: one short retry, then `env_write_failed` naming the
 *   file.
 * - Every other byte is kept: comments, order, blank lines, CRLF line endings, a BOM. Every
 *   assignment of the key (also `export KEY=`) is replaced; when there is none, one line is
 *   appended. A current value that spans several lines (an open quote) is refused rather than
 *   half-replaced (`invalid_env_value`).
 * - `.env.example` is never touched (the package's `install:<name>` step adds the empty
 *   placeholder there), and the value is never logged: it is returned once for the command to
 *   show.
 *
 * Known limit: two processes replacing keys of one `.env` at the same moment can lose one of the
 * two updates (read, change, rename). Token commands are run by a person, one at a time.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { openRegularFile, UnsafeFileError } from '../support/safe-file.ts'
import { DevkitError } from './errors.ts'
import { fromLines, shapeOf, toLines } from './text.ts'

/**
 * Options for {@link replaceEnvSecret}.
 *
 * @example
 * const options: ReplaceEnvSecretOptions = { bytes: 48, create: true }
 */
export interface ReplaceEnvSecretOptions {
  /** Random bytes in the secret, 16 to 128. Default 32 (43 base64url characters). */
  readonly bytes?: number
  /** Create `.env` (mode `0o600`) when it doesn't exist. Default `false`: a missing file is refused. */
  readonly create?: boolean
}

/** Test seams: the secret generator and the rename. Not exported from `/devkit`. */
export interface ReplaceEnvSecretDeps {
  readonly randomSecret?: (bytes: number) => string
  readonly rename?: (from: string, to: string) => Promise<void>
  /** Pause before the one retry of a transient rename failure. Default 100 ms. */
  readonly retryDelayMs?: number
}

const KEY = /^[A-Z][A-Z0-9_]*$/
/** An assignment line: optional `export`, the key, `=` with its spacing, the value. */
const ASSIGNMENT = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=[ \t]*)(.*)$/
const MIN_BYTES = 16
const MAX_BYTES = 128
const DEFAULT_BYTES = 32
const NEW_FILE_MODE = 0o600
/** Rename failures that a file briefly held open on Windows causes. */
const TRANSIENT: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])

/**
 * Generate a new random secret (base64url, `bytes` of entropy, default 32), write it over `key` in
 * the app's `.env` (appending the key when the file has none), atomically, and return it so the
 * command can show it once.
 *
 * @param root - the app's root folder (the one holding `.env`).
 * @param key - the env key to replace, UPPER_SNAKE_CASE.
 * @param options - entropy and whether a missing `.env` may be created.
 * @returns the new secret. Show it once; it is not logged anywhere.
 * @throws {@link DevkitError} `invalid_env_key`, `invalid_env_value` (bad `bytes`, or a current
 *   value that spans lines), `unsafe_env_path`, `file_not_found` or `env_write_failed`.
 *
 * @example
 * import { replaceEnvSecret } from '@strutvane/framework/devkit'
 *
 * const token = await replaceEnvSecret(app.basePath, 'INSPECTOR_TOKEN')
 * io.line(`New token (shown once): ${token}`)
 */
export function replaceEnvSecret(
  root: string,
  key: string,
  options: ReplaceEnvSecretOptions = {},
): Promise<string> {
  return replaceEnvSecretWith(root, key, options, {})
}

/**
 * {@link replaceEnvSecret} with injectable dependencies, for tests (a rename that fails, a fixed
 * secret). Internal: not exported from `/devkit`.
 *
 * @example
 * await replaceEnvSecretWith(dir, 'TOKEN', {}, { rename: async () => { throw crash } })
 */
export async function replaceEnvSecretWith(
  root: string,
  key: string,
  options: ReplaceEnvSecretOptions,
  deps: ReplaceEnvSecretDeps,
): Promise<string> {
  if (typeof key !== 'string' || !KEY.test(key))
    throw new DevkitError(
      'invalid_env_key',
      `"${String(key)}" is not a valid env key: use UPPER_SNAKE_CASE, starting with a letter (e.g. INSPECTOR_TOKEN).`,
    )
  const bytes = options.bytes ?? DEFAULT_BYTES
  if (!Number.isInteger(bytes) || bytes < MIN_BYTES || bytes > MAX_BYTES)
    throw new DevkitError(
      'invalid_env_value',
      `bytes must be a whole number from ${MIN_BYTES} to ${MAX_BYTES} (got ${String(bytes)}).`,
    )
  const path = join(root, '.env')
  const current = await readEnv(path, options.create === true)
  const secret = (deps.randomSecret ?? defaultSecret)(bytes)
  const text = withSecret(current?.text ?? '', key, secret)
  await writeAtomic(path, text, current?.mode ?? NEW_FILE_MODE, deps)
  return secret
}

function defaultSecret(bytes: number): string {
  return randomBytes(bytes).toString('base64url')
}

/**
 * Read `.env` through the safe-file checks. `undefined` when it is missing and `create` allows
 * that; refused when missing otherwise, or when it is a link, not a regular file, or hard-linked.
 */
async function readEnv(
  path: string,
  create: boolean,
): Promise<{ readonly text: string; readonly mode: number } | undefined> {
  const before = await lstat(path).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  })
  if (before === undefined) {
    if (create) return undefined
    throw new DevkitError(
      'file_not_found',
      `${path} does not exist. Create it first (copy .env.example), or pass { create: true } if this app should get a new .env.`,
    )
  }
  if (before.isSymbolicLink()) throw unsafePath(path, 'it is a symbolic link')
  if (!before.isFile()) throw unsafePath(path, 'it is not a regular file')
  let handle: Awaited<ReturnType<typeof openRegularFile>>
  try {
    handle = await openRegularFile(path, 'read', { label: '.env file' })
  } catch (error) {
    if (error instanceof UnsafeFileError)
      throw unsafePath(
        path,
        error.code === 'file_is_symlink' ? 'it is a symbolic link' : 'it is not a regular file',
        error,
      )
    throw error
  }
  try {
    const stats = await handle.stat()
    // Replacing the file by rename would silently split a hard link: the other name would keep
    // the old secret. Refuse instead of surprising.
    if (stats.nlink > 1) throw unsafePath(path, 'it has more than one hard link')
    return { text: await handle.readFile('utf8'), mode: stats.mode & 0o7777 }
  } finally {
    await handle.close()
  }
}

function unsafePath(path: string, why: string, cause?: unknown): DevkitError {
  return new DevkitError(
    'unsafe_env_path',
    `Refusing to write ${path}: ${why}. Replace it with a regular file owned by the app's account, then run the command again.`,
    cause === undefined ? undefined : { cause },
  )
}

/**
 * The file text with every assignment of `key` set to `secret`, or one line appended. Exported
 * for the property tests.
 *
 * @example
 * withSecret('A=1\nTOKEN=old\n', 'TOKEN', 'new') // 'A=1\nTOKEN=new\n'
 */
export function withSecret(text: string, key: string, secret: string): string {
  const shape = shapeOf(text)
  const lines = toLines(text)
  let found = false
  const next = lines.map((line) => {
    const match = ASSIGNMENT.exec(line)
    if (match === null || match[2] !== key) return line
    if (opensMultilineValue(match[4] ?? ''))
      throw new DevkitError(
        'invalid_env_value',
        `The current value of ${key} in .env spans several lines; replace that value by hand with a one-line placeholder, then run the command again.`,
      )
    found = true
    return `${match[1] ?? ''}${key}${match[3] ?? '='}${secret}`
  })
  if (!found) next.push(`${key}=${secret}`)
  // An empty or newly created file ends with a newline; otherwise the file keeps its own shape.
  return fromLines(next, {
    eol: shape.eol,
    bom: shape.bom,
    finalNewline: lines.length === 0 || shape.finalNewline,
  })
}

/** True when a value starts a quote it doesn't close on the same line (a multi-line value). */
function opensMultilineValue(raw: string): boolean {
  const value = raw.trimStart()
  const quote = value[0]
  if (quote !== '"' && quote !== "'" && quote !== '`') return false
  return value.indexOf(quote, 1) === -1
}

/** Temporary file in the same folder, then rename over the target; one retry when held open. */
async function writeAtomic(
  path: string,
  text: string,
  mode: number,
  deps: ReplaceEnvSecretDeps,
): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`)
  const doRename = deps.rename ?? rename
  try {
    // O_EXCL: never reuses (or follows a link at) an existing name.
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      mode,
    )
    try {
      await handle.writeFile(text, 'utf8')
      // The umask may have removed bits from `mode`; set the old file's mode exactly.
      await handle.chmod(mode).catch(() => undefined)
    } finally {
      await handle.close()
    }
    try {
      await doRename(temporary, path)
    } catch (error) {
      if (!TRANSIENT.has(errorCode(error) ?? '')) throw error
      await new Promise((resolve) => setTimeout(resolve, deps.retryDelayMs ?? 100))
      await doRename(temporary, path)
    }
  } catch (error) {
    throw new DevkitError(
      'env_write_failed',
      `Could not write ${path} (${errorCode(error) ?? 'unknown error'}); the old file is unchanged. Close any program holding it (an editor, a dev watcher) and run the command again.`,
      { cause: error },
    )
  } finally {
    // After a successful rename the temporary file is gone; after a failure it must not linger.
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}
