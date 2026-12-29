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
 * - The write is atomic and durable: a temporary file in the same folder (created exclusively,
 *   with the old file's mode, or `0o600` for a new one), flushed to disk, then a rename over
 *   `.env`, then (on POSIX) a flush of the folder, so a power cut leaves either the old file or
 *   the new one, never an empty one. A failure leaves the old file untouched and removes the
 *   temporary file. On Windows a rename can fail with `EPERM` while a dev watcher or a scanner
 *   holds the file: one short retry, then `env_write_failed` naming the file.
 * - The temporary file is named `.env.<random>.tmp`, so the `.env*` / `.env.*` ignore rules that
 *   every generated app ships (`.gitignore`) also cover it if the process dies before the rename.
 *   When it can't be removed after a failure, a process warning (`STRUTVANE_ENV_TEMP_LEFT`) names
 *   it, so the developer deletes it instead of finding it later.
 * - The replacement keeps the old file's owner and group (POSIX). Run as root (a `sudo` or a
 *   `docker exec` as root), it hands the file back to the old owner; run as another account that
 *   can't, it refuses (`unsafe_env_path`) rather than leave a `.env` the app's account may no
 *   longer read. On Windows the new file gets the folder's inherited permissions (ACL), not a
 *   custom per-file ACL the old one may have had; keep `.env` in a folder only the app's account
 *   can read.
 * - Every other byte is kept: comments, order, blank lines, CRLF line endings, a BOM. The file must
 *   be valid UTF-8 (`invalid_env_value` otherwise), so nothing is silently re-encoded. Every
 *   assignment of the key (also `export KEY=`) is replaced; when there is none, one line is
 *   appended. Lines inside another key's quoted multi-line value (a PEM key) are never mistaken
 *   for assignments, and the result is checked with the same parser the app boots with
 *   (`node:util` `parseEnv`): the key must read back as the new secret and every other key
 *   unchanged, or nothing is written. A current value that spans several lines (an open quote) is
 *   refused rather than half-replaced (`invalid_env_value`).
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
import { type FileHandle, lstat, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { parseEnv } from 'node:util'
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

/** Test seams: the secret generator, the rename and the clean-up. Not exported from `/devkit`. */
export interface ReplaceEnvSecretDeps {
  readonly randomSecret?: (bytes: number) => string
  readonly rename?: (from: string, to: string) => Promise<void>
  /** Pause before the one retry of a transient rename failure. Default 100 ms. */
  readonly retryDelayMs?: number
  /** Removes the temporary file after a failure. Default `rm(path, { force: true })`. */
  readonly remove?: (path: string) => Promise<void>
  /** Reports a temporary file that could not be removed. Default: a Node process warning. */
  readonly warn?: (message: string) => void
}

/** The old file's owner and group (POSIX), which the replacement must keep. */
interface Owner {
  readonly uid: number
  readonly gid: number
}

/** What {@link readEnv} learns about the current `.env`. */
interface CurrentEnv {
  readonly text: string
  readonly mode: number
  readonly owner: Owner | undefined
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
  await writeAtomic(path, text, current?.mode ?? NEW_FILE_MODE, current?.owner, deps)
  return secret
}

function defaultSecret(bytes: number): string {
  return randomBytes(bytes).toString('base64url')
}

/**
 * Read `.env` through the safe-file checks. `undefined` when it is missing and `create` allows
 * that; refused when missing otherwise, or when it is a link, not a regular file, or hard-linked.
 */
async function readEnv(path: string, create: boolean): Promise<CurrentEnv | undefined> {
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
    return {
      text: decodeUtf8(path, await handle.readFile()),
      mode: stats.mode & 0o7777,
      // Windows reports uid/gid 0 for every file; ownership there is an ACL, handled by the folder.
      owner: process.platform === 'win32' ? undefined : { uid: stats.uid, gid: stats.gid },
    }
  } finally {
    await handle.close()
  }
}

/**
 * Decode `.env` as strict UTF-8. A lenient decode would turn each invalid byte into U+FFFD and
 * the write would then change bytes the developer never asked to change; refuse instead. The BOM
 * is kept in the text (`ignoreBOM`) so the file keeps it.
 */
function decodeUtf8(path: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (error) {
    throw new DevkitError(
      'invalid_env_value',
      `${path} is not valid UTF-8, so it can't be edited without changing other bytes. Save it as UTF-8 in your editor, then run the command again.`,
      { cause: error },
    )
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
 * Lines inside another key's quoted value that spans lines are skipped, following the rule of the
 * parser the app boots with (`node:util` `parseEnv`): a value that opens a quote closes at the
 * next same quote anywhere further down the file, or, when there is none, is a one-line value.
 * The result is then parsed again with `parseEnv` and must read back as `key` = `secret` with
 * every other key unchanged; otherwise nothing is returned (`invalid_env_value`), so a layout this
 * scanner misreads can never corrupt another value.
 *
 * @example
 * withSecret('A=1\nTOKEN=old\n', 'TOKEN', 'new') // 'A=1\nTOKEN=new\n'
 */
export function withSecret(text: string, key: string, secret: string): string {
  const shape = shapeOf(text)
  const lines = toLines(text)
  let found = false
  const next = [...lines]
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const match = ASSIGNMENT.exec(line)
    if (match !== null && match[2] === key) {
      if (opensQuote(match[4] ?? '') !== undefined)
        throw new DevkitError(
          'invalid_env_value',
          `The current value of ${key} in .env spans several lines; replace that value by hand with a one-line placeholder, then run the command again.`,
        )
      found = true
      next[index] = `${match[1] ?? ''}${key}${match[3] ?? '='}${secret}`
      continue
    }
    // Another key's value that opens a quote: skip to the line holding its closing quote.
    index = lastLineOfValue(lines, index)
  }
  if (!found) next.push(`${key}=${secret}`)
  // An empty or newly created file ends with a newline; otherwise the file keeps its own shape.
  const result = fromLines(next, {
    eol: shape.eol,
    bom: shape.bom,
    finalNewline: lines.length === 0 || shape.finalNewline,
  })
  assertOnlyKeyChanged(text, result, key, secret)
  return result
}

/**
 * The quote a raw value opens and leaves open on its own line (`"`, `'` or a backtick), or
 * `undefined` for a value that is unquoted or closes its quote on the same line.
 */
function opensQuote(raw: string): string | undefined {
  const value = raw.trimStart()
  const quote = value[0]
  if (quote !== '"' && quote !== "'" && quote !== '`') return undefined
  return value.indexOf(quote, 1) === -1 ? quote : undefined
}

/**
 * For a line that assigns a value opening a quote left open on that line, the index of the line
 * holding the closing quote; otherwise `index` itself. Mirrors `parseEnv`: any non-comment line
 * with `=` is an assignment, and an open quote with no closing one below is a one-line value.
 */
function lastLineOfValue(lines: readonly string[], index: number): number {
  const line = lines[index] ?? ''
  if (line.trimStart().startsWith('#')) return index
  const equals = line.indexOf('=')
  if (equals === -1) return index
  const quote = opensQuote(line.slice(equals + 1))
  if (quote === undefined) return index
  for (let next = index + 1; next < lines.length; next += 1)
    if ((lines[next] ?? '').includes(quote)) return next
  return index
}

/** `parseEnv` without a leading BOM (it would otherwise become part of the first key). */
function parsed(text: string): Readonly<Record<string, string | undefined>> {
  return parseEnv(text.startsWith('\uFEFF') ? text.slice(1) : text)
}

/**
 * Refuse the edit unless the app's own parser reads `after` exactly as `before` with only `key`
 * set to `secret`. Names keys only, never values.
 */
function assertOnlyKeyChanged(before: string, after: string, key: string, secret: string): void {
  const old = parsed(before)
  const now = parsed(after)
  const keys = new Set([...Object.keys(old), ...Object.keys(now)])
  keys.delete(key)
  const changed = [...keys].filter((name) => old[name] !== now[name])
  if (now[key] === secret && changed.length === 0) return
  throw new DevkitError(
    'invalid_env_value',
    `Could not replace ${key} in .env without changing other values${changed.length > 0 ? ` (${changed.sort().join(', ')})` : ''}; the file is unchanged. Edit ${key} by hand, then run the command again.`,
  )
}

/**
 * Temporary file in the same folder, flushed, then renamed over the target (one retry when held
 * open), then the folder flushed (POSIX). The temporary name starts with `.env.` so the app's
 * ignore rules cover it.
 */
async function writeAtomic(
  path: string,
  text: string,
  mode: number,
  owner: Owner | undefined,
  deps: ReplaceEnvSecretDeps,
): Promise<void> {
  const temporary = temporaryPath(path)
  const doRename = deps.rename ?? rename
  let renamed = false
  try {
    // O_EXCL: never reuses (or follows a link at) an existing name.
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      mode,
    )
    try {
      await handle.writeFile(text, 'utf8')
      if (owner !== undefined) await keepOwner(handle, owner, path)
      // The umask may have removed bits from `mode`; set the old file's mode exactly (after any
      // chown, which can clear set-id bits).
      await handle.chmod(mode).catch(() => undefined)
      // Flush the bytes before the rename: otherwise a power cut can leave a renamed, empty file.
      await handle.sync()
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
    renamed = true
    await syncFolder(dirname(path))
  } catch (error) {
    if (error instanceof DevkitError) throw error
    throw new DevkitError(
      'env_write_failed',
      `Could not write ${path} (${errorCode(error) ?? 'unknown error'}); the old file is unchanged. Close any program holding it (an editor, a dev watcher) and run the command again.`,
      { cause: error },
    )
  } finally {
    // After a successful rename the temporary file is gone; after a failure it must not linger,
    // and if it does, the developer is told where (never silently: it holds a copy of `.env`).
    if (!renamed) await removeTemporary(temporary, deps)
  }
}

/**
 * The temporary file's path: `.env.<12 hex>.tmp` next to `.env`. The name matches the `.env*`
 * and `.env.*` ignore patterns of generated apps, and the framework only ever loads `.env`
 * itself. Exported for the tests.
 *
 * @example
 * temporaryPath('/srv/app/.env') // '/srv/app/.env.3f9c0a1b2d4e.tmp'
 */
export function temporaryPath(path: string): string {
  return join(dirname(path), `${basename(path)}.${randomBytes(6).toString('hex')}.tmp`)
}

async function removeTemporary(temporary: string, deps: ReplaceEnvSecretDeps): Promise<void> {
  try {
    await (deps.remove ?? ((file: string) => rm(file, { force: true })))(temporary)
  } catch (error) {
    const warn = deps.warn ?? processWarning
    warn(
      `Could not remove the temporary file ${temporary} (${errorCode(error) ?? 'unknown error'}). It holds a copy of .env: delete it by hand.`,
    )
  }
}

/**
 * The Node warning code for a temporary file left behind. A process warning code (upper case by
 * Node's convention), not an error code.
 */
const TEMP_LEFT_WARNING = 'STRUTVANE_ENV_TEMP_LEFT'

/** A Node process warning: shown on stderr once, without the framework's logger (devkit has none). */
function processWarning(message: string): void {
  process.emitWarning(message, { type: 'Warning', code: TEMP_LEFT_WARNING })
}

/** The part of a file handle {@link keepOwner} needs (a seam for tests that can't be root). */
export interface OwnedHandle {
  stat(): Promise<{ readonly uid: number; readonly gid: number }>
  chown(uid: number, gid: number): Promise<void>
}

/**
 * Give the replacement the old file's owner and group, or refuse. As root the `chown` succeeds;
 * as the owner it usually already matches (or the group can be set); as anyone else it fails and
 * the write is refused before the rename, so `.env` never changes hands. Exported for the tests.
 *
 * @throws {@link DevkitError} `unsafe_env_path` when the owner or group can't be kept.
 * @example
 * await keepOwner(handle, { uid: 1000, gid: 1000 }, '/srv/app/.env')
 */
export async function keepOwner(
  handle: OwnedHandle | FileHandle,
  owner: Owner,
  path: string,
): Promise<void> {
  const created = await handle.stat()
  if (created.uid === owner.uid && created.gid === owner.gid) return
  try {
    await handle.chown(owner.uid, owner.gid)
  } catch (error) {
    throw unsafePath(
      path,
      `it is owned by another account (uid ${owner.uid}, gid ${owner.gid}) and the replacement can't be given back to it. Run the command as that account (or as root)`,
      error,
    )
  }
}

/**
 * Flush the folder after the rename so the new name itself survives a power cut (POSIX). Some
 * filesystems refuse to flush a folder (`EINVAL`); the rename has happened by then, so that is
 * not a failure. Windows has no folder flush and needs none here.
 */
async function syncFolder(folder: string): Promise<void> {
  if (process.platform === 'win32') return
  let handle: FileHandle | undefined
  try {
    handle = await open(folder, constants.O_RDONLY)
    await handle.sync()
  } catch {
    // Best effort, see above.
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}
