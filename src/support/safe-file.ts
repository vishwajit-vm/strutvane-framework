/**
 * Open a file the app reads or writes under a shared directory (`storage/logs`: log files, task
 * output) without following a symbolic link at the file itself, and only if it is a regular file.
 *
 * Why: such directories can often be written by more than one account. If the file's name is a
 * symbolic link, writing would change whatever file the link points at (truncating it, for task
 * output that replaces its file), and reading would show that file's contents in the log viewer
 * or `log:tail`. The framework never needs to follow a link at these files, so it refuses one.
 *
 * How, per platform:
 * - **POSIX (Linux, macOS, BSD):** the file is opened with `O_NOFOLLOW`, so the kernel itself
 *   refuses a link at the last path component, atomically. `O_NONBLOCK` is added too (no effect
 *   on a regular file), so a FIFO in the file's place fails at once instead of holding an I/O
 *   thread until the other end appears.
 * - **Windows:** Node exposes no `O_NOFOLLOW` there, so the path is checked with `lstat` before the
 *   open, and again after it: the opened file must be the very file now at the path (same device
 *   and file id) and not a link, or the handle is closed before it is used. This leaves a race: a
 *   link swapped in before the open and swapped back out before the second check is still
 *   followed for that one open. Creating a symbolic link on Windows needs the "Create symbolic
 *   links" privilege (administrator or Developer Mode), which narrows who can use that window;
 *   keep the directory writable only by the app's own account to close it.
 *
 * On every platform the opened file must be a regular file; for writing, it must also have
 * exactly one hard link (another name for the same data could sit outside the directory). A file
 * to be replaced is truncated only **after** every check, never by the open itself.
 *
 * Known limit: a directory on the way (`storage/logs` as a link to another disk) is followed on
 * purpose.
 *
 * New files are created with mode `0o640` by default (owner read/write, group read, nothing for
 * others; the process umask can only remove bits). Logs and task output can hold personal data.
 *
 * Imports only Node built-ins, so every layer may use it.
 *
 * @module
 */
import { constants, type Stats } from 'node:fs'
import { type FileHandle, lstat, open } from 'node:fs/promises'

/** What the file is opened for. `truncate` empties an existing file after the checks. */
export type SafeFileIntent = 'read' | 'append' | 'truncate'

/** Options for {@link openRegularFile}. */
export interface SafeFileOptions {
  /** What the file is, for the error message (`log file`, `task output file`). Default `file`. */
  readonly label?: string
  /** How to fix it, appended to the error message. */
  readonly hint?: string
  /** Mode of a newly created file. Default `0o640`. Ignored for `read`. */
  readonly mode?: number
  /**
   * The platform's `O_NOFOLLOW` flag; `null` switches to the `lstat` checks (what Windows uses).
   * Only for tests, so both strategies run on one platform.
   */
  readonly noFollow?: number | null
}

/** Default mode of a newly created file: owner read/write, group read. */
export const DEFAULT_FILE_MODE = 0o640

/** Why {@link openRegularFile} refused a path. */
export type UnsafeFileCode = 'file_is_symlink' | 'file_not_regular' | 'file_hard_linked'

/**
 * Thrown when a path is a symbolic link or not a regular file, or (for writing) has more than one
 * hard link. The message names the file.
 */
export class UnsafeFileError extends Error {
  override readonly name = 'UnsafeFileError'
  readonly code: UnsafeFileCode
  readonly path: string

  constructor(code: UnsafeFileCode, path: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.code = code
    this.path = path
  }
}

/**
 * Error codes an `O_NOFOLLOW` open returns for a symbolic link: `ELOOP` on Linux and macOS,
 * `EMLINK` on FreeBSD.
 */
const LINK_REFUSED: ReadonlySet<string> = new Set(['ELOOP', 'EMLINK'])

/**
 * Open `path` for `intent`, refusing a symbolic link at the file itself, anything that is not a
 * regular file, and (for `append` and `truncate`) a file with more than one hard link. `append`
 * and `truncate` create a missing file; `read` does not.
 *
 * @throws {@link UnsafeFileError} naming the file when it is refused (see above); any
 *   other open error unchanged (`ENOENT`, `EACCES`, `EISDIR`…).
 *
 * @example
 * const handle = await openRegularFile('storage/logs/strutvane.log', 'append', { label: 'log file' })
 */
export async function openRegularFile(
  path: string,
  intent: SafeFileIntent,
  options: SafeFileOptions = {},
): Promise<FileHandle> {
  const noFollow =
    options.noFollow === undefined ? (constants.O_NOFOLLOW ?? null) : options.noFollow
  const handle =
    noFollow === null
      ? await openChecked(path, intent, options)
      : await openNoFollow(path, intent, noFollow, options)
  const opened = await handle
    .stat()
    .catch((error: unknown) => closeAndThrow(handle, toError(error)))
  if (!opened.isFile())
    return closeAndThrow(handle, refusal('file_not_regular', path, intent, options))
  // A file with a second hard link is the same data under another name, possibly outside this
  // directory: writing (or emptying) it would change that other file too. Checked before any
  // truncation. Reading it is harmless.
  if (intent !== 'read' && opened.nlink > 1)
    return closeAndThrow(handle, refusal('file_hard_linked', path, intent, options))
  if (intent === 'truncate')
    await handle.truncate(0).catch((error: unknown) => closeAndThrow(handle, toError(error)))
  return handle
}

/**
 * `lstat` of `path` when it is a regular file, `undefined` when it is missing, a symbolic link or
 * anything else. For listings (sizes, dates) that must skip what {@link openRegularFile} refuses.
 *
 * @example
 * const stats = await regularFileStats('storage/logs/strutvane.log')
 */
export async function regularFileStats(path: string): Promise<Stats | undefined> {
  const stats = await lstat(path).catch(() => undefined)
  return stats?.isFile() ? stats : undefined
}

/** POSIX: the kernel refuses a link at the last component (`O_NOFOLLOW`), atomically. */
async function openNoFollow(
  path: string,
  intent: SafeFileIntent,
  noFollow: number,
  options: SafeFileOptions,
): Promise<FileHandle> {
  const access =
    intent === 'read'
      ? constants.O_RDONLY
      : constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
  const flags = access | (constants.O_NONBLOCK ?? 0) | noFollow
  try {
    return await open(path, flags, options.mode ?? DEFAULT_FILE_MODE)
  } catch (error) {
    const code = errorCode(error)
    if (code !== undefined && LINK_REFUSED.has(code)) {
      // These codes have other meanings too (a link loop on the way, too many links): only call
      // it a symbolic link when it really is one.
      const stats = await lstat(path).catch(() => undefined)
      if (stats?.isSymbolicLink()) throw refusal('file_is_symlink', path, intent, options, error)
    }
    // A FIFO with no reader, opened non-blocking for writing.
    if (code === 'ENXIO') throw refusal('file_not_regular', path, intent, options, error)
    throw error
  }
}

/** Windows: `lstat` before the open, then make sure the opened file is the one at the path. */
async function openChecked(
  path: string,
  intent: SafeFileIntent,
  options: SafeFileOptions,
): Promise<FileHandle> {
  const before = await lstat(path).catch((error: unknown) => {
    // Missing: a write creates it, a read reports ENOENT from the open below.
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  })
  if (before?.isSymbolicLink()) throw refusal('file_is_symlink', path, intent, options)
  // Never 'w': truncating at the open would happen before the second check. `truncate` opens
  // for plain writing (not append): Windows only lets a handle with write access set the length.
  const mode = options.mode ?? DEFAULT_FILE_MODE
  const handle =
    intent === 'read'
      ? await open(path, 'r')
      : intent === 'append'
        ? await open(path, 'a', mode)
        : await open(path, constants.O_WRONLY | constants.O_CREAT, mode)
  // bigint: NTFS/ReFS file ids don't fit in a double.
  const [opened, now] = await Promise.all([
    handle.stat({ bigint: true }),
    lstat(path, { bigint: true }),
  ]).catch((error: unknown) => closeAndThrow(handle, toError(error)))
  if (now.isSymbolicLink() || now.dev !== opened.dev || now.ino !== opened.ino)
    return closeAndThrow(handle, refusal('file_is_symlink', path, intent, options))
  return handle
}

function refusal(
  code: UnsafeFileCode,
  path: string,
  intent: SafeFileIntent,
  options: SafeFileOptions,
  cause?: unknown,
): UnsafeFileError {
  const what =
    code === 'file_is_symlink'
      ? 'it is a symbolic link'
      : code === 'file_hard_linked'
        ? 'it has more than one hard link'
        : 'it is not a regular file'
  const verb = intent === 'read' ? 'read' : 'write'
  const hint = options.hint === undefined ? '' : ` ${options.hint}`
  return new UnsafeFileError(
    code,
    path,
    `refusing to ${verb} the ${options.label ?? 'file'} "${path}": ${what}.${hint}`,
    cause,
  )
}

/** Close `handle` (ignoring a close failure) and throw `error`. */
async function closeAndThrow(handle: FileHandle, error: Error): Promise<never> {
  await handle.close().catch(() => undefined)
  throw error
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
