/**
 * Signed links of private disks (`disk.temporaryUrl(key)`) in the v2 Application (#131).
 *
 * 0.6.1 built the links but only the v1 runtime mounted the route that checks them, so every
 * `temporaryUrl()` in an Application answered 404. With the skeleton's disks the private `local`
 * disk signs under `/storage/local/…`, which sits inside the public disk's `/storage` path: the
 * signed check must win for signed requests, and a plain request must still reach the public disk.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageDisk } from '../../src/contracts/storage.ts'
import { createTestClock } from '../../src/core/clock.ts'
import { ClockToken, LoggerToken } from '../../src/core/tokens.ts'
import { Application } from '../../src/foundation/application.ts'
import { type ConfigFiles, defineConfig } from '../../src/foundation/config.ts'
import { type AnyProvider, ServiceProvider as Provider } from '../../src/foundation/provider.ts'
import { createStorageManager } from '../../src/storage/manager.ts'
import { createMemoryDisk } from '../../src/storage/memory-disk.ts'
import { StorageManagerToken } from '../../src/tokens.ts'
import { MemoryLogger, NOW, testEnv } from '../app/helpers.ts'

const temporary: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const folder of temporary.splice(0))
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

const appConfig = defineConfig((env) => ({
  env: env.string('APP_ENV', 'production'),
  debug: env.boolean('APP_DEBUG', false),
  url: env.string('APP_URL', 'http://localhost'),
  key: env.string('APP_KEY'),
}))

/** The skeleton's config/filesystems.ts, plus a private disk with its own url. */
const filesystems = defineConfig((env) => ({
  default: env.string('FILESYSTEM_DISK', 'local'),
  disks: {
    local: { driver: 'local', root: 'storage/app/private', visibility: 'private' },
    public: {
      driver: 'local',
      root: 'storage/app/public',
      visibility: 'public',
      url: `${env.url('APP_URL', 'http://localhost:3000')}/storage`,
    },
    invoices: {
      driver: 'local',
      root: 'storage/app/invoices',
      url: 'http://localhost:3000/files/invoices',
    },
  },
}))

function build(
  config: ConfigFiles = { app: appConfig, filesystems },
  providers: readonly AnyProvider[] = [],
): Application {
  const root = mkdtempSync(join(tmpdir(), 'strut-signed-'))
  temporary.push(root)
  const app = Application.configure({ basePath: root, env: { ...testEnv, APP_DEBUG: 'false' } })
    .withConfig(config)
    .withProviders(providers)
    .create()
  app.container.value(LoggerToken, new MemoryLogger())
  app.container.value(ClockToken, createTestClock(NOW))
  return app
}

const get = (app: Application, path: string, init: RequestInit = {}): Promise<Response> =>
  app.handle(new Request(`http://localhost${path}`, init))

/** The path and query of a signed link (the disks hand out a path or a full URL). */
const pathOf = (link: string): string => {
  const url = new URL(link, 'http://localhost')
  return `${url.pathname}${url.search}`
}

const PDF = new TextEncoder().encode('%PDF-1.7 private numbers')

async function withFiles(): Promise<{ app: Application; local: StorageDisk }> {
  const app = build()
  await app.boot()
  const manager = app.make(StorageManagerToken)
  const local = manager.disk('local')
  await local.put('reports/q1.pdf', PDF, { contentType: 'application/pdf' })
  await local.put('page.html', '<script>alert(1)</script>', { contentType: 'text/html' })
  await manager.disk('public').put('logo.png', 'png bytes', { contentType: 'image/png' })
  return { app, local }
}

describe('signed links of private disks in an Application (#131)', () => {
  it('serves a temporaryUrl link with private, no-store headers', async () => {
    const { app, local } = await withFiles()
    const link = pathOf(await local.temporaryUrl('reports/q1.pdf'))
    expect(link.startsWith('/storage/local/reports/q1.pdf?')).toBe(true)
    const response = await get(app, link)
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PDF)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')

    const head = await get(app, link, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
  })

  it('serves a private disk at the path of its own url', async () => {
    const { app } = await withFiles()
    const invoices = app.make(StorageManagerToken).disk('invoices')
    await invoices.put('2027/1.pdf', PDF, { contentType: 'application/pdf' })
    const link = pathOf(await invoices.temporaryUrl('2027/1.pdf'))
    expect(link.startsWith('/files/invoices/2027/1.pdf?')).toBe(true)
    expect((await get(app, link)).status).toBe(200)
  })

  it('sends active content as a download', async () => {
    const { app, local } = await withFiles()
    const response = await get(app, pathOf(await local.temporaryUrl('page.html')))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('content-disposition')).toMatch(/^attachment;/)
  })

  it('refuses a tampered signature, another key, and an expired link', async () => {
    const { app, local } = await withFiles()
    await local.put('reports/q2.pdf', PDF, { contentType: 'application/pdf' })
    const link = pathOf(await local.temporaryUrl('reports/q1.pdf', { expiresInSeconds: 60 }))
    const url = new URL(link, 'http://localhost')
    const signature = url.searchParams.get('signature') ?? ''
    url.searchParams.set(
      'signature',
      `${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`,
    )
    expect((await get(app, `${url.pathname}${url.search}`)).status).toBe(403)
    expect((await get(app, link.replace('q1.pdf', 'q2.pdf'))).status).toBe(403)

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    const expired = await get(app, link)
    expect(expired.status).toBe(403)
    expect(await expired.text()).not.toContain('private numbers')
  })

  it('never serves a private file without a signature, nor traversal out of the disk', async () => {
    const { app, local } = await withFiles()
    expect((await get(app, '/storage/local/reports/q1.pdf')).status).toBe(404)
    const link = new URL(await local.temporaryUrl('reports/q1.pdf'), 'http://localhost')
    for (const path of [
      '/storage/local/..%2f..%2f.env',
      '/storage/local/%2e%2e/%2e%2e/.env',
      '/storage/local/reports/..%2f..%2fpublic%2flogo.png',
    ]) {
      const response = await get(app, `${path}${link.search}`)
      expect([403, 404], path).toContain(response.status)
      expect(response.headers.get('content-disposition'), path).toBeNull()
    }
  })

  it('leaves the public disk and other methods alone', async () => {
    const { app } = await withFiles()
    expect((await get(app, '/storage/logo.png')).status).toBe(200)
    const post = await get(app, '/storage/local/reports/q1.pdf?signature=x&expires=1', {
      method: 'POST',
    })
    expect(post.headers.get('content-disposition')).toBeNull()
  })

  it('mounts nothing when a provider binds its own storage manager (@strutvane/storage serves its own links)', async () => {
    const cloud = createStorageManager({
      default: 'local',
      disks: [createMemoryDisk({ name: 'local', signingSecret: 'x'.repeat(32) })],
    })
    class FilesProvider extends Provider {
      override register(app: Application): void {
        app.container.value(StorageManagerToken, cloud)
      }
    }
    const app = build(undefined, [FilesProvider])
    await app.boot()
    const disk = app.make(StorageManagerToken).disk('local')
    await disk.put('a.txt', 'cloud')
    expect((await get(app, pathOf(await disk.temporaryUrl('a.txt')))).status).toBe(404)
  })
})
