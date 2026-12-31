/**
 * Where `generatedResources` is read (RFC-0027 §10 Q2, framework 0.6, framework#84).
 *
 * 0.5.6 read it from the app's `config/auth.ts`, a file the auth package owns: a read the
 * integration map does not allow. 0.6 reads it from the framework's own `config/api.ts`, still
 * honours the old key with one warning naming the new place, and refuses to boot when the two
 * files disagree, so the framework and the permission package never act on two answers.
 *
 * Failure scenarios covered: a typo in either file stops the boot and names the file; the two
 * files disagreeing stops the boot and names both values; a `config/api.ts` that throws stops the
 * boot (fail closed); a `config/auth.ts` that can't be loaded counts as not setting the key (the
 * auth package reports it); nothing set at all is `'admin-only'`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigRepository } from '../../src/foundation/config.ts'
import {
  parseGeneratedResources,
  readGeneratedResources,
} from '../../src/http/app/generated-resources.ts'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir.ts'

const folders: string[] = []

afterEach(() => {
  for (const folder of folders.splice(0)) removeTempDir(folder)
})

/** A fresh app root (fresh file paths, so no module cached by an earlier case is reused). */
function app(files: Record<string, string>): string {
  const root = makeTempDir('sv-genres-')
  folders.push(root)
  mkdirSync(join(root, 'config'), { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content)
  return root
}

async function read(
  root: string,
  tree: Record<string, unknown> = {},
  env: Record<string, string> = {},
): Promise<{ access: string; warnings: string[] }> {
  const warnings: string[] = []
  const access = await readGeneratedResources(root, new ConfigRepository(tree), {
    env,
    warn: (message) => warnings.push(message),
  })
  return { access, warnings }
}

describe('generatedResources: the framework reads config/api.ts (0.6)', () => {
  it("is 'admin-only' when nothing sets it, without a warning", async () => {
    expect(await read(app({}))).toEqual({ access: 'admin-only', warnings: [] })
  })

  it('reads api.generatedResources from the config tree', async () => {
    const root = app({})
    expect(await read(root, { api: { generatedResources: 'role-map' } })).toEqual({
      access: 'role-map',
      warnings: [],
    })
  })

  it('the config tree wins over a config/api.ts the tree does not list', async () => {
    const root = app({ 'config/api.ts': "export default { generatedResources: 'role-map' }\n" })
    expect((await read(root, { api: { docs: true } })).access).toBe('admin-only')
  })

  it('reads a plain-data config/api.ts the tree does not list', async () => {
    const root = app({ 'config/api.ts': "export default { generatedResources: 'role-map' }\n" })
    expect(await read(root)).toEqual({ access: 'role-map', warnings: [] })
  })

  it('builds a defineConfig config/api.ts against the environment', async () => {
    const root = app({
      'config/api.ts':
        "export default { build: (env) => ({ generatedResources: env.string('GENERATED', 'admin-only') }) }\n",
    })
    expect((await read(root, {}, { GENERATED: 'role-map' })).access).toBe('role-map')
  })

  it('a typo in config/api.ts stops the boot and names the file', async () => {
    const root = app({})
    await expect(read(root, { api: { generatedResources: 'rolemap' } })).rejects.toMatchObject({
      name: 'BootError',
      code: 'invalid_generated_resources',
      message: 'config/api.ts sets generatedResources to "rolemap".',
    })
  })

  it('a config/api.ts that throws stops the boot (fail closed)', async () => {
    const root = app({ 'config/api.ts': "throw new Error('broken api config')\n" })
    await expect(read(root)).rejects.toThrow('broken api config')
  })
})

describe('generatedResources: the 0.5.x key in config/auth.ts (deprecated, gone in 0.7)', () => {
  it('is still read, with one warning naming config/api.ts', async () => {
    const root = app({ 'config/auth.ts': "export default { generatedResources: 'role-map' }\n" })
    const { access, warnings } = await read(root)
    expect(access).toBe('role-map')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("Add generatedResources: 'role-map' to config/api.ts")
    expect(warnings[0]).toContain('0.7')
  })

  it('is read from the auth config tree first', async () => {
    const root = app({ 'config/auth.ts': "export default { generatedResources: 'role-map' }\n" })
    const { access, warnings } = await read(root, { auth: { generatedResources: 'admin-only' } })
    expect(access).toBe('admin-only')
    expect(warnings).toHaveLength(1)
  })

  it('both files agreeing: the value, and the warning to remove the old key', async () => {
    const root = app({ 'config/auth.ts': "export default { generatedResources: 'role-map' }\n" })
    const { access, warnings } = await read(root, { api: { generatedResources: 'role-map' } })
    expect(access).toBe('role-map')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('remove the key from config/auth.ts')
  })

  it.each([
    ['role-map', 'admin-only'],
    ['admin-only', 'role-map'],
  ])(
    'config/api.ts %s and config/auth.ts %s disagree: boot stops naming both',
    async (api, auth) => {
      const root = app({})
      await expect(
        read(root, { api: { generatedResources: api }, auth: { generatedResources: auth } }),
      ).rejects.toMatchObject({
        name: 'BootError',
        code: 'invalid_generated_resources',
        message: `config/api.ts sets generatedResources to '${api}', but config/auth.ts sets it to '${auth}'.`,
      })
    },
  )

  it('a typo in the old key stops the boot and names config/auth.ts', async () => {
    const root = app({ 'config/auth.ts': "export default { generatedResources: 'yes' }\n" })
    await expect(read(root)).rejects.toMatchObject({
      code: 'invalid_generated_resources',
      message: 'config/auth.ts sets generatedResources to "yes".',
    })
  })

  it('a config/auth.ts that cannot be loaded counts as not setting it', async () => {
    const root = app({ 'config/auth.ts': "throw new Error('auth reports this itself')\n" })
    expect(await read(root)).toEqual({ access: 'admin-only', warnings: [] })
  })
})

describe('parseGeneratedResources', () => {
  it('accepts the two names and undefined, refuses anything else', () => {
    expect(parseGeneratedResources(undefined)).toBe('admin-only')
    expect(parseGeneratedResources('admin-only')).toBe('admin-only')
    expect(parseGeneratedResources('role-map')).toBe('role-map')
    for (const value of ['', 'ROLE-MAP', 'role_map', true, 1, null, {}, ['role-map']])
      expect(() => parseGeneratedResources(value)).toThrow(/generatedResources/)
  })
})
