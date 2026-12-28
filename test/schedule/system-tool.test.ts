/**
 * `windowsSystemTool`: Windows system tools (taskkill) are run by absolute path, never by bare
 * name, so the task's working directory is never searched for them.
 */
import { existsSync } from 'node:fs'
import { win32 } from 'node:path'
import { describe, expect, test } from 'vitest'
import { windowsSystemTool } from '../../src/schedule/system-tool.ts'

describe('windowsSystemTool', () => {
  test('uses SystemRoot when it is a drive-qualified absolute path', () => {
    expect(windowsSystemTool('taskkill.exe', { SystemRoot: 'D:\\Win' })).toBe(
      'D:\\Win\\System32\\taskkill.exe',
    )
    expect(windowsSystemTool('taskkill.exe', { SYSTEMROOT: 'E:/OS' })).toBe(
      'E:\\OS\\System32\\taskkill.exe',
    )
  })

  test.each([
    ['unset', {}],
    ['empty', { SystemRoot: '' }],
    ['relative', { SystemRoot: 'Windows' }],
    ['dot-relative', { SystemRoot: '.\\Windows' }],
    ['drive-relative', { SystemRoot: 'C:Windows' }],
    ['rooted without a drive', { SystemRoot: '\\Windows' }],
  ])('falls back to C:\\Windows when SystemRoot is %s', (_label, env) => {
    expect(windowsSystemTool('taskkill.exe', env)).toBe('C:\\Windows\\System32\\taskkill.exe')
  })

  test('is always an absolute Windows path, whatever platform runs it', () => {
    const path = windowsSystemTool('taskkill.exe', {})
    expect(win32.isAbsolute(path)).toBe(true)
    expect(path).not.toContain('/')
  })

  test.runIf(process.platform === 'win32')('on Windows, points at the real taskkill.exe', () => {
    expect(existsSync(windowsSystemTool('taskkill.exe'))).toBe(true)
  })

  test.runIf(process.platform !== 'win32')(
    'elsewhere, still a Windows path (never resolved against this host)',
    () => {
      expect(windowsSystemTool('taskkill.exe', process.env)).toMatch(/^[A-Za-z]:\\.*taskkill\.exe$/)
    },
  )
})
