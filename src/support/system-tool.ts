/**
 * Where a Windows system tool lives, as an absolute path.
 *
 * Why: when a program is started by bare name (`taskkill`), Windows (and libuv, which Node uses to
 * find it) looks in the **current working directory before `PATH`**. A scheduled task runs with
 * the app root as its working directory, so a stray `taskkill.exe` there would run instead of the
 * real one. Tools that ship with Windows always live in `%SystemRoot%\System32`, so the absolute
 * path removes the lookup altogether.
 *
 * Internal (not exported by any entry): used by the scheduler and `killProcessTree()`
 * (`process-tree.ts`). A shared leaf: it imports only Node built-ins.
 *
 * @module
 */
import { win32 } from 'node:path'

/** Where Windows is installed when `SystemRoot` is missing or unusable. */
const DEFAULT_SYSTEM_ROOT = 'C:\\Windows'

/** A drive-qualified absolute path (`C:\…` or `C:/…`): the only shape `SystemRoot` ever takes. */
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/

/**
 * The absolute path of a tool in `%SystemRoot%\System32`. A missing, empty or relative
 * `SystemRoot` falls back to `C:\Windows`, because a relative root would bring the working
 * directory back into the lookup. Always a Windows path (built with `path.win32`), whatever
 * platform this runs on, so it can be tested anywhere.
 *
 * @example
 * windowsSystemTool('taskkill.exe') // 'C:\\Windows\\System32\\taskkill.exe'
 */
export function windowsSystemTool(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  // `process.env` is case-insensitive on Windows; a plain object (tests, a custom env) is not.
  const root = env['SystemRoot'] ?? env['SYSTEMROOT']
  const base = root !== undefined && DRIVE_ABSOLUTE.test(root) ? root : DEFAULT_SYSTEM_ROOT
  return win32.join(base, 'System32', name)
}
