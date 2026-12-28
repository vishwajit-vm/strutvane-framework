/**
 * framework#70: the public key settings reach **every** connection the framework opens to
 * MySQL/MariaDB, not only the pool: the version probe of `openDatabase` (the first connection, so
 * the one that signs in on a cold server cache) and the unpooled `KILL QUERY` connection.
 *
 * mysql2 is replaced by a recorder here (no server): the test is about which options are passed.
 * Real sign-ins are in `test/runtime/database-connection-errors.test.ts`.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test, vi } from 'vitest'
import { databaseSettings, mysqlOptions, openDatabase } from '../../src/database/config.ts'
import { killQuery } from '../../src/database/db/mysql-driver.ts'

const opened = vi.hoisted(() => [] as Record<string, unknown>[])

vi.mock('mysql2/promise', () => {
  const createConnection = async (options: Record<string, unknown>) => {
    opened.push(options)
    return {
      query: async () => [[{ version: '8.4.3' }], []],
      end: async () => undefined,
      destroy: () => undefined,
    }
  }
  return { default: { createConnection, createPool: () => ({}) }, createConnection }
})

const root = mkdtempSync(join(tmpdir(), 'sv-mysql-pk-wiring-'))
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .publicKey.export({ type: 'spki', format: 'pem' })
  .toString()
writeFileSync(join(root, 'server.pem'), pem)

const env = {
  APP_ENV: 'local',
  DB_CONNECTION: 'mysql',
  DB_HOST: '127.0.0.1',
  DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true',
  DB_SERVER_PUBLIC_KEY: 'server.pem',
}

describe('every MySQL connection gets the public key settings', () => {
  test('the version probe of openDatabase (and the migration connection)', async () => {
    const settings = databaseSettings(env, root)
    for (const options of [{}, { forMigrations: { lockTimeoutMs: 1_000 } }]) {
      opened.length = 0
      const connection = await openDatabase(settings, options)
      await connection.close()
      expect(opened).toHaveLength(1)
      expect(opened[0]).toMatchObject({ allowPublicKeyRetrieval: true, serverPublicKey: pem })
    }
  })

  test('without the keys, nothing is passed (mysql2 keeps retrieval off)', async () => {
    opened.length = 0
    const connection = await openDatabase(
      databaseSettings({ APP_ENV: 'local', DB_CONNECTION: 'mysql' }, root),
    )
    await connection.close()
    expect(opened[0]).not.toHaveProperty('allowPublicKeyRetrieval')
    expect(opened[0]).not.toHaveProperty('serverPublicKey')
  })

  test('the KILL QUERY connection, with the default connector and an injected one', async () => {
    const options = mysqlOptions(databaseSettings(env, root))
    opened.length = 0
    await killQuery(options, 42, { timeoutMs: 1_000 })
    expect(opened[0]).toMatchObject({ allowPublicKeyRetrieval: true, serverPublicKey: pem })

    const injected: Readonly<Record<string, unknown>>[] = []
    await killQuery(options, 42, {
      timeoutMs: 1_000,
      connect: async (settings) => {
        injected.push(settings)
        return {
          query: async () => undefined,
          end: async () => undefined,
          destroy: () => undefined,
        }
      },
    })
    expect(injected[0]).toMatchObject({ allowPublicKeyRetrieval: true, serverPublicKey: pem })
  })
})
