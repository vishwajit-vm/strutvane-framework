/**
 * Acceptance F-05 (2026-12-01): on SQLite, a Laravel-standard alter-table migration
 * (`up`: `foreignId('warehouse_id')->constrained()`, `down`: `dropConstrainedForeignId`) on a
 * table that other tables point at broke `migrate` for good: compiling its `down()` needs a table
 * rebuild, which was refused because `order_items` references `products`.
 *
 * Proven here on every engine with the acceptance app's own tables: the migration applies, rolls
 * back and re-applies, and the referencing rows survive with their links intact (RESTRICT,
 * CASCADE and SET NULL children, plus a self reference). On SQLite the rebuild runs with foreign
 * keys off and a `foreign_key_check` before commit: a broken reference rolls everything back, and
 * foreign keys are back on afterwards either way.
 */
import { afterEach, describe, expect, test } from 'vitest'
import { migrate, rollback } from '../../../src/migrations/runner.ts'
import { downSql } from '../../../src/schema/ddl/ddl.ts'
import { migration } from '../../../src/schema/migration.ts'
import { replayMigrations } from '../../../src/schema/replay.ts'
import { count, ENGINES, engineTitle, type OpenDatabase, query } from './engines.ts'

const step = (name: string, up: Parameters<typeof migration>[0]) => ({
  name,
  migration: migration(up),
})

const replay = replayMigrations([
  step('2026_12_01_000001_create_products_table', {
    up(schema) {
      schema.create('products', (t) => {
        t.id()
        t.string('name', 100)
        t.foreignId('replaces_id').nullable().constrained('products').nullOnDelete()
      })
    },
    down(schema) {
      schema.dropIfExists('products')
    },
  }),
  step('2026_12_01_000002_create_order_items_table', {
    up(schema) {
      schema.create('order_items', (t) => {
        t.id()
        t.foreignId('product_id').constrained('products').restrictOnDelete()
        t.integer('quantity').default(1)
      })
      schema.create('product_photos', (t) => {
        t.id()
        t.foreignId('product_id').constrained('products').cascadeOnDelete()
      })
      schema.create('reviews', (t) => {
        t.id()
        t.foreignId('product_id').nullable().constrained('products').nullOnDelete()
      })
    },
    down(schema) {
      schema.dropIfExists('reviews')
      schema.dropIfExists('product_photos')
      schema.dropIfExists('order_items')
    },
  }),
  step('2026_12_01_000003_create_warehouses_table', {
    up(schema) {
      schema.create('warehouses', (t) => {
        t.id()
        t.string('name', 100)
      })
    },
    down(schema) {
      schema.dropIfExists('warehouses')
    },
  }),
  step('2026_12_01_000004_add_warehouse_id_to_products_table', {
    up(schema) {
      schema.table('products', (t) => {
        t.foreignId('warehouse_id').nullable().constrained('warehouses').restrictOnDelete()
      })
    },
    down(schema) {
      schema.table('products', (t) => {
        t.dropConstrainedForeignId('warehouse_id')
      })
    },
  }),
])

describe.each(ENGINES)('a foreign key column on a referenced table on $name (F-05)', (engine) => {
  let db: OpenDatabase | undefined
  afterEach(async () => {
    await db?.close()
    db = undefined
  })

  test.skipIf(engine.skipped !== undefined)(engineTitle(engine), async () => {
    db = await engine.open()
    const connection = db.connection
    // The first three migrations, then rows that reference products in every way.
    await migrate(connection, { ...replay, migrations: replay.migrations.slice(0, 3) })
    await query(connection, `INSERT INTO "products" ("id", "name") VALUES (1, 'Widget')`)
    await query(
      connection,
      `INSERT INTO "products" ("id", "name", "replaces_id") VALUES (2, 'Widget 2', 1)`,
    )
    await query(connection, `INSERT INTO "order_items" ("product_id", "quantity") VALUES (1, 3)`)
    await query(connection, `INSERT INTO "product_photos" ("product_id") VALUES (1)`)
    await query(connection, `INSERT INTO "reviews" ("product_id") VALUES (2)`)
    await query(connection, `INSERT INTO "warehouses" ("id", "name") VALUES (1, 'Main')`)

    // up: the alter-table migration applies.
    expect((await migrate(connection, replay)).ran).toEqual([
      '2026_12_01_000004_add_warehouse_id_to_products_table',
    ])
    await query(connection, `UPDATE "products" SET "warehouse_id" = 1 WHERE "id" = 1`)

    // down: dropConstrainedForeignId (a table rebuild on SQLite) keeps every row and link.
    expect((await rollback(connection, replay)).rolledBack).toEqual([
      '2026_12_01_000004_add_warehouse_id_to_products_table',
    ])
    await expectRowsKept()

    // up again, and the new foreign key is enforced.
    await migrate(connection, replay)
    await query(connection, `UPDATE "products" SET "warehouse_id" = 1 WHERE "id" = 1`)
    await expect(query(connection, `DELETE FROM "warehouses" WHERE "id" = 1`)).rejects.toThrow()
    await expectRowsKept()

    // Foreign keys are on again after the rebuild: the RESTRICT child still blocks a delete.
    await expect(query(connection, `DELETE FROM "products" WHERE "id" = 1`)).rejects.toThrow()

    async function expectRowsKept(): Promise<void> {
      expect(await count(connection, 'products')).toBe(2)
      expect(await count(connection, 'order_items')).toBe(1)
      expect(await count(connection, 'product_photos')).toBe(1)
      const [review] = await query(connection, `SELECT "product_id" FROM "reviews"`)
      expect(Number(review?.['product_id'])).toBe(2)
      const [second] = await query(
        connection,
        `SELECT "replaces_id" FROM "products" WHERE "id" = 2`,
      )
      expect(Number(second?.['replaces_id'])).toBe(1)
    }
  })
})

describe('SQLite rebuilds fail closed', () => {
  const sqlite = ENGINES.find((engine) => engine.name === 'sqlite')

  test("down() of the acceptance migration compiles (it used to throw, which blocked migrate's generation)", () => {
    const last = replay.migrations.at(-1)
    if (last === undefined) throw new Error('no migration')
    const statements = downSql(last, 'sqlite')
    expect(statements[0]).toMatch(/^CREATE TABLE "__strutvane_rebuild_products"/)
    expect(statements).toContain('DROP TABLE "products"')
  })

  test('a broken reference rolls the whole rebuild back, and foreign keys end up on', async () => {
    if (sqlite === undefined) throw new Error('no sqlite engine')
    const db = await sqlite.open()
    try {
      const connection = db.connection
      await migrate(connection, replay)
      await query(connection, `INSERT INTO "products" ("id", "name") VALUES (1, 'Widget')`)
      // A reference that was already broken (written while foreign keys were off).
      await query(connection, 'PRAGMA foreign_keys = OFF')
      await query(connection, `INSERT INTO "order_items" ("product_id") VALUES (99)`)
      await query(connection, 'PRAGMA foreign_keys = ON')
      await expect(rollback(connection, replay)).rejects.toThrow(
        /broken foreign key reference\(s\), the first in "order_items" pointing at "products"/,
      )
      // Nothing was rolled back: the column and the bookkeeping row are still there.
      const columns = await query(connection, `PRAGMA table_info("products")`)
      expect(columns.map((column) => column['name'])).toContain('warehouse_id')
      expect(await count(connection, 'migrations')).toBe(4)
      const [pragma] = await query(connection, 'PRAGMA foreign_keys')
      expect(Number(pragma?.['foreign_keys'])).toBe(1)
    } finally {
      await db.close()
    }
  })
})
