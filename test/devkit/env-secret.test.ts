/**
 * RFC-0042 K1: `replaceEnvSecret()`. Replace and append, byte-for-byte preservation of the rest
 * (comments, order, CRLF, BOM, `export`), refusals (bad keys and sizes, a symbolic link, a
 * directory, a hard link, a missing file without `create`, a multi-line current value), the
 * atomic write (a crash before the rename leaves the old file and no temporary file), the one
 * Windows retry, and the mode kept on POSIX.
 */
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterAll, describe, expect, it } from 'vitest'
import { replaceEnvSecret, replaceEnvSecretWith, withSecret } from '../../src/devkit/env-secret.ts'
import { DevkitError } from '../../src/devkit/errors.ts'
import { replaceEnvSecret as fromIndex } from '../../src/devkit/index.ts'

const root = mkdtempSync(join(tmpdir(), 'sv-env-secret-'))
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

let counter = 0
/** A fresh app folder, with `.env` holding `env` when given. */
function app(env?: string): string {
  const dir = join(root, `app-${++counter}`)
  mkdirSync(dir)
  if (env !== undefined) writeFileSync(join(dir, '.env'), env)
  return dir
}
const read = (dir: string): string => readFileSync(join(dir, '.env'), 'utf8')
const leftovers = (dir: string): string[] =>
  readdirSync(dir).filter((name) => name.endsWith('.tmp'))

async function devkitError(promise: Promise<unknown>, code: string): Promise<DevkitError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(DevkitError)
  expect(error).toMatchObject({ code })
  return error as DevkitError
}

const canSymlink = ((): boolean => {
  const dir = app('X=1\n')
  try {
    symlinkSync(join(dir, '.env'), join(dir, 'probe'), 'file')
    return true
  } catch {
    return false
  }
})()

describe('replaceEnvSecret', () => {
  it('is exported from /devkit', () => {
    expect(fromIndex).toBe(replaceEnvSecret)
  })

  it('replaces the key, keeps every other byte, and returns the new secret', async () => {
    const before =
      '# App\nAPP_NAME=demo\n\n# Inspector\nINSPECTOR_TOKEN=old-value\nLOG_LEVEL=info\n'
    const dir = app(before)
    const secret = await replaceEnvSecret(dir, 'INSPECTOR_TOKEN')
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(read(dir)).toBe(before.replace('old-value', secret))
    expect(leftovers(dir)).toEqual([])
  })

  it('appends the key when the file has none, and gives each call a new secret', async () => {
    const dir = app('APP_NAME=demo')
    const first = await replaceEnvSecret(dir, 'METRICS_TOKEN', { bytes: 16 })
    expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(read(dir)).toBe(`APP_NAME=demo\nMETRICS_TOKEN=${first}`)
    const second = await replaceEnvSecret(dir, 'METRICS_TOKEN', { bytes: 128 })
    expect(second).not.toBe(first)
    expect(second).toHaveLength(171)
    expect(read(dir)).toBe(`APP_NAME=demo\nMETRICS_TOKEN=${second}`)
  })

  it('keeps CRLF line endings, a BOM, `export` and spacing, and replaces every assignment', async () => {
    const dir = app(
      '\uFEFFA=1\r\nexport TOKEN = "old"\r\n# TOKEN=commented\r\nTOKEN=again\r\nB=2\r\n',
    )
    const secret = await replaceEnvSecretWith(dir, 'TOKEN', {}, { randomSecret: () => 'NEW' })
    expect(secret).toBe('NEW')
    expect(read(dir)).toBe(
      '\uFEFFA=1\r\nexport TOKEN = NEW\r\n# TOKEN=commented\r\nTOKEN=NEW\r\nB=2\r\n',
    )
  })

  it('never touches .env.example', async () => {
    const dir = app('TOKEN=x\n')
    writeFileSync(join(dir, '.env.example'), 'TOKEN=\n')
    await replaceEnvSecret(dir, 'TOKEN')
    expect(readFileSync(join(dir, '.env.example'), 'utf8')).toBe('TOKEN=\n')
  })

  it('refuses a missing .env unless create: true, then creates it with mode 0600', async () => {
    const dir = app()
    await devkitError(replaceEnvSecret(dir, 'TOKEN'), 'file_not_found')
    expect(readdirSync(dir)).toEqual([])
    const secret = await replaceEnvSecret(dir, 'TOKEN', { create: true })
    expect(read(dir)).toBe(`TOKEN=${secret}\n`)
    if (process.platform !== 'win32') expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600)
  })

  it.skipIf(process.platform === 'win32')('keeps the file mode on POSIX', async () => {
    const dir = app('TOKEN=x\n')
    chmodSync(join(dir, '.env'), 0o640)
    await replaceEnvSecret(dir, 'TOKEN')
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o640)
  })

  it.each([['token'], ['1TOKEN'], ['TOKEN-X'], ['TOKEN\nEVIL'], [''], ['_TOKEN']])(
    'refuses the key %j before touching the file',
    async (key) => {
      const dir = app('A=1\n')
      await devkitError(replaceEnvSecret(dir, key), 'invalid_env_key')
      expect(read(dir)).toBe('A=1\n')
    },
  )

  it.each([[15], [129], [32.5], [Number.NaN]])('refuses bytes: %s', async (bytes) => {
    const dir = app('A=1\n')
    await devkitError(replaceEnvSecret(dir, 'TOKEN', { bytes }), 'invalid_env_value')
    expect(read(dir)).toBe('A=1\n')
  })

  it('refuses a current value that spans lines, instead of half-replacing it', async () => {
    const before = 'TOKEN="first\nsecond"\nB=2\n'
    const dir = app(before)
    await devkitError(replaceEnvSecret(dir, 'TOKEN'), 'invalid_env_value')
    expect(read(dir)).toBe(before)
  })

  it('refuses a directory in the place of .env', async () => {
    const dir = app()
    mkdirSync(join(dir, '.env'))
    await devkitError(replaceEnvSecret(dir, 'TOKEN', { create: true }), 'unsafe_env_path')
  })

  it.skipIf(!canSymlink)(
    'refuses a symbolic link at .env and leaves its target alone',
    async () => {
      const dir = app()
      const target = join(dir, 'elsewhere.txt')
      writeFileSync(target, 'TOKEN=keep\n')
      symlinkSync(target, join(dir, '.env'), 'file')
      await devkitError(replaceEnvSecret(dir, 'TOKEN'), 'unsafe_env_path')
      await devkitError(replaceEnvSecret(dir, 'TOKEN', { create: true }), 'unsafe_env_path')
      expect(readFileSync(target, 'utf8')).toBe('TOKEN=keep\n')
    },
  )

  it.skipIf(!canSymlink)('refuses a dangling symbolic link even with create: true', async () => {
    const dir = app()
    symlinkSync(join(dir, 'missing.txt'), join(dir, '.env'), 'file')
    await devkitError(replaceEnvSecret(dir, 'TOKEN', { create: true }), 'unsafe_env_path')
    expect(readdirSync(dir).sort()).toEqual(['.env'])
  })

  it('refuses a hard-linked .env (a rename would leave the old secret under the other name)', async () => {
    const dir = app('TOKEN=x\n')
    linkSync(join(dir, '.env'), join(dir, 'other-name'))
    await devkitError(replaceEnvSecret(dir, 'TOKEN'), 'unsafe_env_path')
    expect(read(dir)).toBe('TOKEN=x\n')
  })

  it('a crash before the rename leaves the old file intact and no temporary file', async () => {
    const dir = app('TOKEN=old\n')
    const crash = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    const error = await devkitError(
      replaceEnvSecretWith(dir, 'TOKEN', {}, { rename: () => Promise.reject(crash) }),
      'env_write_failed',
    )
    expect(error.message).toContain('ENOSPC')
    expect(error.cause).toBe(crash)
    expect(read(dir)).toBe('TOKEN=old\n')
    expect(leftovers(dir)).toEqual([])
  })

  it('retries a held file (EPERM) once, then names the file', async () => {
    const dir = app('TOKEN=old\n')
    const held = Object.assign(new Error('held'), { code: 'EPERM' })
    let calls = 0
    const { rename } = await import('node:fs/promises')
    await replaceEnvSecretWith(
      dir,
      'TOKEN',
      {},
      {
        randomSecret: () => 'NEW',
        retryDelayMs: 1,
        rename: (from, to) => (++calls === 1 ? Promise.reject(held) : rename(from, to)),
      },
    )
    expect(calls).toBe(2)
    expect(read(dir)).toBe('TOKEN=NEW\n')

    const again = app('TOKEN=old\n')
    let attempts = 0
    const error = await devkitError(
      replaceEnvSecretWith(
        again,
        'TOKEN',
        {},
        {
          retryDelayMs: 1,
          rename: () => {
            attempts += 1
            return Promise.reject(held)
          },
        },
      ),
      'env_write_failed',
    )
    expect(attempts).toBe(2)
    expect(error.message).toContain(join(again, '.env'))
    expect(read(again)).toBe('TOKEN=old\n')
    expect(leftovers(again)).toEqual([])
  })

  it('never puts the secret in an error message', async () => {
    const dir = app('TOKEN=old\n')
    const error = await devkitError(
      replaceEnvSecretWith(
        dir,
        'TOKEN',
        {},
        {
          randomSecret: () => 'SUPER-SECRET-VALUE',
          rename: () => Promise.reject(new Error('boom')),
        },
      ),
      'env_write_failed',
    )
    expect(error.message).not.toContain('SUPER-SECRET-VALUE')
  })
})

describe('withSecret (the text edit)', () => {
  const line = fc.oneof(
    fc.constantFrom('', '# comment', 'A=1', 'export B="two words"', 'TOKENX=1', 'XTOKEN=2'),
    fc.stringMatching(/^[A-Z][A-Z0-9_]{0,8}=[a-z0-9]{0,8}$/),
  )

  it('changes only TOKEN lines, and the key ends up assigned exactly the secret', () => {
    fc.assert(
      fc.property(
        fc.array(line),
        fc.constantFrom('\n', '\r\n'),
        fc.boolean(),
        (lines, eol, end) => {
          const text = lines.join(eol) + (end && lines.length > 0 ? eol : '')
          const out = withSecret(text, 'TOKEN', 'S3CRET')
          const kept = out.split(/\r?\n/).filter((l) => !/^TOKEN=/.test(l))
          const original = text.split(/\r?\n/).filter((l) => !/^TOKEN=/.test(l))
          // Every other line survives, in order (the appended line is the only addition).
          expect(kept.filter((l) => l !== '')).toEqual(original.filter((l) => l !== ''))
          expect(out.split(/\r?\n/).filter((l) => l === 'TOKEN=S3CRET').length).toBeGreaterThan(0)
          expect(out).not.toMatch(/^TOKEN=(?!S3CRET$)/m)
        },
      ),
    )
  })
})
