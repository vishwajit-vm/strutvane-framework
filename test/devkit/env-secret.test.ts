/**
 * RFC-0042 K1: `replaceEnvSecret()`. Replace and append, byte-for-byte preservation of the rest
 * (comments, order, CRLF, BOM, `export`), refusals (bad keys and sizes, a symbolic link, a
 * directory, a hard link, a missing file without `create`, a multi-line current value), the
 * atomic write (a crash before the rename leaves the old file and no temporary file), the one
 * Windows retry, and the mode kept on POSIX. Durability and robustness: the temporary name is
 * covered by the generated app's `.env*` ignore rule, a temporary file that can't be removed is
 * reported by name, the bytes and the folder are flushed, the owner is kept or the write refused,
 * other keys' multi-line values are never edited (checked with `parseEnv`), and a file that is
 * not valid UTF-8 is refused.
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
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, matchesGlob } from 'node:path'
import { parseEnv } from 'node:util'
import fc from 'fast-check'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import {
  keepOwner,
  type OwnedHandle,
  replaceEnvSecret,
  replaceEnvSecretWith,
  temporaryPath,
  withSecret,
} from '../../src/devkit/env-secret.ts'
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

describe('replaceEnvSecret: temporary file, durability and ownership', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // The ignore rules of a generated app (skeleton `template/.gitignore`: `.env*`, `!.env.example`)
  // and of most hand-written ones (`.env.*`). The temporary copy of `.env` must match them.
  const IGNORED = ['.env*', '.env.*']

  it("names the temporary file so the app's .env ignore rules cover it", async () => {
    const dir = app('TOKEN=old\n')
    let seen = ''
    const { rename } = await import('node:fs/promises')
    await replaceEnvSecretWith(
      dir,
      'TOKEN',
      {},
      {
        rename: (from, to) => {
          seen = from
          return rename(from, to)
        },
      },
    )
    const name = basename(seen)
    expect(name).toMatch(/^\.env\.[0-9a-f]{12}\.tmp$/)
    for (const pattern of IGNORED) expect(matchesGlob(name, pattern)).toBe(true)
    expect(name).not.toBe('.env.example')
    expect(basename(temporaryPath(join(dir, '.env')))).not.toBe(name)
  })

  it('reports a temporary file it could not remove, by name, and still fails cleanly', async () => {
    const dir = app('TOKEN=old\n')
    const warnings: string[] = []
    let temporary = ''
    const error = await devkitError(
      replaceEnvSecretWith(
        dir,
        'TOKEN',
        {},
        {
          rename: (from) => {
            temporary = from
            return Promise.reject(Object.assign(new Error('gone'), { code: 'EIO' }))
          },
          remove: () => Promise.reject(Object.assign(new Error('held'), { code: 'EBUSY' })),
          warn: (message) => warnings.push(message),
        },
      ),
      'env_write_failed',
    )
    expect(error.message).toContain('EIO')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(temporary)
    expect(warnings[0]).toContain('EBUSY')
    expect(read(dir)).toBe('TOKEN=old\n')
    rmSync(temporary, { force: true })
  })

  it('by default the warning is a Node process warning with a stable code', async () => {
    const dir = app('TOKEN=old\n')
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    await devkitError(
      replaceEnvSecretWith(
        dir,
        'TOKEN',
        {},
        {
          rename: () => Promise.reject(new Error('boom')),
          remove: () => Promise.reject(new Error('held')),
        },
      ),
      'env_write_failed',
    )
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit.mock.calls[0]?.[1]).toMatchObject({ code: 'STRUTVANE_ENV_TEMP_LEFT' })
    for (const name of leftovers(dir)) rmSync(join(dir, name), { force: true })
  })

  it('does not try to remove anything after a successful rename', async () => {
    const dir = app('TOKEN=old\n')
    let removed = 0
    await replaceEnvSecretWith(
      dir,
      'TOKEN',
      {},
      {
        remove: () => {
          removed += 1
          return Promise.resolve()
        },
      },
    )
    expect(removed).toBe(0)
  })

  it('flushes the new bytes before the rename (and the folder after it on POSIX)', async () => {
    const dir = app('TOKEN=old\n')
    const probe = await open(join(dir, '.env'), 'r')
    const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
    await probe.close()
    const order: string[] = []
    const original = proto.sync
    vi.spyOn(proto, 'sync').mockImplementation(function (this: unknown) {
      order.push('sync')
      return original.call(this)
    })
    const { rename } = await import('node:fs/promises')
    await replaceEnvSecretWith(
      dir,
      'TOKEN',
      {},
      {
        rename: (from, to) => {
          order.push('rename')
          return rename(from, to)
        },
      },
    )
    expect(order).toEqual(
      process.platform === 'win32' ? ['sync', 'rename'] : ['sync', 'rename', 'sync'],
    )
  })

  it.skipIf(process.platform === 'win32')('keeps the owner and group on POSIX', async () => {
    const dir = app('TOKEN=x\n')
    const before = statSync(join(dir, '.env'))
    await replaceEnvSecret(dir, 'TOKEN')
    const after = statSync(join(dir, '.env'))
    expect([after.uid, after.gid]).toEqual([before.uid, before.gid])
  })

  describe('keepOwner', () => {
    const handle = (
      ids: { uid: number; gid: number },
      chown: (uid: number, gid: number) => Promise<void>,
    ): OwnedHandle => ({ stat: () => Promise.resolve(ids), chown })

    it('changes nothing when the owner and group already match', async () => {
      const chown = vi.fn(() => Promise.resolve())
      await keepOwner(handle({ uid: 1000, gid: 1000 }, chown), { uid: 1000, gid: 1000 }, '/a/.env')
      expect(chown).not.toHaveBeenCalled()
    })

    it('gives the file back to the old owner (run as root)', async () => {
      const chown = vi.fn((_uid: number, _gid: number) => Promise.resolve())
      await keepOwner(handle({ uid: 0, gid: 0 }, chown), { uid: 1000, gid: 1001 }, '/a/.env')
      expect(chown).toHaveBeenCalledWith(1000, 1001)
    })

    it('refuses, naming the file, when the owner cannot be kept', async () => {
      const denied = Object.assign(new Error('not permitted'), { code: 'EPERM' })
      const error = await devkitError(
        keepOwner(
          handle({ uid: 1000, gid: 1000 }, () => Promise.reject(denied)),
          { uid: 1001, gid: 1001 },
          '/a/.env',
        ),
        'unsafe_env_path',
      )
      expect(error.message).toContain('/a/.env')
      expect(error.message).toContain('uid 1001')
      expect(error.cause).toBe(denied)
    })
  })
})

describe('replaceEnvSecret: reading the file like the app does', () => {
  const PEM = 'PRIVATE_KEY="-----BEGIN KEY-----\nTOKEN=not-an-assignment\n-----END KEY-----"\n'

  it.each([
    ['a double-quoted multi-line value', PEM],
    ['a single-quoted multi-line value', "NOTE='first\nTOKEN=inside'\n"],
    ['a backtick multi-line value', 'NOTE=`first\nTOKEN=inside`\n'],
    ['a key with a space (still an assignment to parseEnv)', 'A B="x\nTOKEN=inside"\n'],
    ['an opening quote after spaces', 'NOTE=  "x\nTOKEN=inside"\n'],
  ])('never edits a TOKEN= line inside %s', (_label, value) => {
    const text = `${value}TOKEN=real\n`
    const out = withSecret(text, 'TOKEN', 'NEW')
    expect(out).toBe(`${value}TOKEN=NEW\n`)
    const before = parseEnv(text)
    const after = parseEnv(out)
    expect(after['TOKEN']).toBe('NEW')
    expect({ ...after, TOKEN: before['TOKEN'] }).toEqual(before)
  })

  it('appends the key when its only "assignment" is inside another value', () => {
    expect(withSecret(PEM, 'TOKEN', 'NEW')).toBe(`${PEM}TOKEN=NEW\n`)
  })

  it('treats an escaped quote the way parseEnv does (it closes the value)', () => {
    const text = 'A="abc\\"\nTOKEN=x\n'
    expect(parseEnv(text)).toMatchObject({ TOKEN: 'x' })
    expect(withSecret(text, 'TOKEN', 'NEW')).toBe('A="abc\\"\nTOKEN=NEW\n')
  })

  it('an unclosed quote with no closing quote below is a one-line value, as for parseEnv', () => {
    expect(withSecret('A="open\nTOKEN=x\n', 'TOKEN', 'NEW')).toBe('A="open\nTOKEN=NEW\n')
  })

  it('refuses, naming only keys, when the edit would change another value for parseEnv', () => {
    // A lone CR is a line break for parseEnv but not for the line scanner: the guard catches it.
    let caught: unknown
    try {
      withSecret('A="x\rTOKEN=y"\r', 'TOKEN', 'SECRET-VALUE')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DevkitError)
    expect(caught).toMatchObject({ code: 'invalid_env_value' })
    expect((caught as DevkitError).message).toContain('(A)')
    expect((caught as DevkitError).message).not.toContain('SECRET-VALUE')
  })

  it('refuses to append after a blank value that parseEnv reads as taking the next line', () => {
    // parseEnv('A= \nT=1') gives A = 'T=1': an appended TOKEN line would become A's value.
    expect(parseEnv('A= \nT=1')).toEqual({ A: 'T=1' })
    let caught: unknown
    try {
      withSecret('A= ', 'TOKEN', 'NEW')
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'invalid_env_value' })
    expect((caught as DevkitError).message).toContain('(A)')
  })

  it('refuses a .env that is not valid UTF-8 and leaves it byte for byte', async () => {
    const dir = app()
    const bytes = Buffer.from([0x41, 0x3d, 0xff, 0xfe, 0x0a, 0x54, 0x4f, 0x4b, 0x3d, 0x31, 0x0a])
    writeFileSync(join(dir, '.env'), bytes)
    await devkitError(replaceEnvSecret(dir, 'TOK'), 'invalid_env_value')
    expect(readFileSync(join(dir, '.env')).equals(bytes)).toBe(true)
    expect(leftovers(dir)).toEqual([])
  })

  it('keeps every other line byte for byte when the file is valid UTF-8 (property)', () => {
    // No trailing blank after `=`: parseEnv reads `A= ` + newline as swallowing the next line
    // (covered by its own test below), so those layouts are refused rather than edited.
    const value = fc.stringMatching(/^([a-zA-Z0-9]([a-zA-Z0-9 ]{0,4}[a-zA-Z0-9])?)?$/)
    const entry = fc.oneof(
      value.map((v) => `A=${v}`),
      value.map((v) => `PEM="${v}\nTOKEN=${v}\n${v}"`),
      fc.constant('# TOKEN=commented'),
      fc.constant('TOKEN=old'),
    )
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 6 }), (entries) => {
        const text = entries.join('\n')
        const out = withSecret(text, 'TOKEN', 'S3CRET')
        const before = parseEnv(text)
        const after = parseEnv(out)
        expect(after['TOKEN']).toBe('S3CRET')
        expect({ ...after, TOKEN: before['TOKEN'] }).toEqual(before)
      }),
    )
  })
})
