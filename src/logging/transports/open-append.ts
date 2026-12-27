/**
 * Open a log file for appending, refusing a symbolic link in its place.
 *
 * Why: a log file lives in a directory other processes can often write to (`storage/logs`). If
 * the file's name is a symbolic link, appending would write log lines into whatever file the link
 * points at. The logger never needs to follow a link at the file itself, so it refuses one.
 *
 * How, per platform:
 * - **POSIX (Linux, macOS, BSD):** the file is opened with `O_NOFOLLOW`, so the kernel itself
 *   refuses a link at the last path component, atomically. There is no window between a check and
 *   the open.
 * - **Windows:** Node exposes no `O_NOFOLLOW` there, so the path is checked with `lstat` before the
 *   open, and again after it: the opened file must be the very file now at the path (same device
 *   and file id) and not a link, or the handle is closed before anything is written. This leaves a
 *   race: a link swapped in before the open and swapped back out before the second check is
 *   still followed for that one open. Creating a symbolic link on Windows needs the "Create
 *   symbolic links" privilege (administrator or Developer Mode), which narrows who can use that
 *   window; keep `storage/logs` writable only by the app's own account to close it.
 *
 * On every platform the opened file must be a regular file. POSIX also opens with `O_NONBLOCK`
 * (no effect on a regular file), so a FIFO in the file's place fails at once instead of holding
 * an I/O thread until a reader appears. Hard links are not detected.
 *
 * Only the file itself is checked: a directory on the way (for example `storage/logs` as a link
 * to another disk) is followed on purpose, as before.
 *
 * Internal to the logging pipeline (not exported by any entry point).
 *
 * @module
 */
import { constants } from 'node:fs'
import { type FileHandle, lstat, open } from 'node:fs/promises'

/**
 * Error codes an `O_NOFOLLOW` open returns for a symbolic link: `ELOOP` on Linux and macOS,
 * `EMLINK` on FreeBSD.
 */
const LINK_REFUSED: ReadonlySet<string> = new Set(['ELOOP', 'EMLINK'])

/** What to do instead: shared by both refusal messages. */
const HOW_TO_FIX =
  'Replace it with a regular file (or remove it), or point the channel at the real directory ' +
  'with LOG_PATH; to send logs to the terminal, use the stderr channel instead.'

/** The error for a log file path that is a symbolic link; the message names the file. */
function symlinkRefused(path: string, cause?: unknown): Error {
  return new Error(
    `refusing to write the log file "${path}": it is a symbolic link. ${HOW_TO_FIX}`,
    cause === undefined ? undefined : { cause },
  )
}

/** The error for a log file path that is not a regular file (a FIFO, a device, a directory…). */
function notRegularFile(path: string, cause?: unknown): Error {
  return new Error(
    `refusing to write the log file "${path}": it is not a regular file. ${HOW_TO_FIX}`,
    cause === undefined ? undefined : { cause },
  )
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/** Close `handle` (ignoring a close failure) and throw `error`. */
async function closeAndThrow(handle: FileHandle, error: Error): Promise<never> {
  await handle.close().catch(() => undefined)
  throw error
}

/**
 * Open `path` for appending (created if missing), refusing a symbolic link at the file itself and
 * anything that is not a regular file.
 *
 * @param noFollow - the platform's `O_NOFOLLOW` flag; `null` (Windows) switches to the `lstat`
 *   checks. A parameter only so tests can run both strategies on one platform.
 * @throws an `Error` naming the file when `path` is a symbolic link or not a regular file; other
 *   open errors unchanged.
 *
 * @example
 * const handle = await openAppendNoFollow('storage/logs/strutvane-2026-12-28.log')
 */
export async function openAppendNoFollow(
  path: string,
  noFollow: number | null = constants.O_NOFOLLOW ?? null,
): Promise<FileHandle> {
  const handle = noFollow === null ? await openChecked(path) : await openNoFollow(path, noFollow)
  const opened = await handle
    .stat()
    .catch((error: unknown) => closeAndThrow(handle, toError(error)))
  if (!opened.isFile()) return closeAndThrow(handle, notRegularFile(path))
  return handle
}

/** POSIX: the kernel refuses a link at the last component (`O_NOFOLLOW`), atomically. */
async function openNoFollow(path: string, noFollow: number): Promise<FileHandle> {
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_APPEND |
    (constants.O_NONBLOCK ?? 0) |
    noFollow
  try {
    return await open(path, flags, 0o666)
  } catch (error) {
    const code = errorCode(error)
    if (code !== undefined && LINK_REFUSED.has(code)) {
      // These codes have other meanings too (a link loop on the way, too many links): only call
      // it a symlinked log file when it really is one.
      const stats = await lstat(path).catch(() => undefined)
      if (stats?.isSymbolicLink()) throw symlinkRefused(path, error)
    }
    // A FIFO with no reader, opened non-blocking for writing.
    if (code === 'ENXIO') throw notRegularFile(path, error)
    throw error
  }
}

/** Windows: `lstat` before the open, then make sure the opened file is the one at the path. */
async function openChecked(path: string): Promise<FileHandle> {
  const before = await lstat(path).catch((error: unknown) => {
    // Missing: the open below creates it. Anything else is the open's problem to report.
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  })
  if (before?.isSymbolicLink()) throw symlinkRefused(path)
  const handle = await open(path, 'a')
  // bigint: NTFS/ReFS file ids don't fit in a double.
  const [opened, now] = await Promise.all([
    handle.stat({ bigint: true }),
    lstat(path, { bigint: true }),
  ]).catch((error: unknown) => closeAndThrow(handle, toError(error)))
  if (now.isSymbolicLink() || now.dev !== opened.dev || now.ino !== opened.ino)
    return closeAndThrow(handle, symlinkRefused(path))
  return handle
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
