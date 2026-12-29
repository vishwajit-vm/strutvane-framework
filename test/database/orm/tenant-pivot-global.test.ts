/**
 * A tenant pivot between a tenant table and a global table (framework#130, acceptance A-08).
 *
 * The shape: `projects` (tenant) ← `project_tag` (tenant: `t.tenant()`) → `tags` (`{ global: true }`),
 * as in a teams app where each team tags its own products with shared reference tags.
 *
 * The bug: a query whose own table is global (`tags`) ran without the tenant setting, so on
 * PostgreSQL the RLS policy of the tenant pivot it joins saw no tenant and hid every pivot row:
 * `include=tags` from a product returned `[]`, while the reverse (`tags → products`, a tenant query)
 * worked. The ORM's own tenant condition on the pivot was there all along, which is why SQLite
 * (no RLS) was fine.
 *
 * The rule these tests pin, for the whole class: a statement tells the connection its tenant when
 * ANY table it touches is tenant-scoped (joins, `withCount` / `whereHas` subqueries included), not
 * only when its own table is. Tenancy stays safe: the pivot rows are still filtered by the ORM's
 * tenant condition and by RLS, so tenant A never sees B's links, and the global side is read as
 * global data.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import {
  type Connection,
  configureOrm,
  Model,
  registerSchema,
  runWithTenant,
  useConnection,
} from '../../../src/database/index.ts'
import type { SchemaSnapshot } from '../../../src/database/schema/snapshot.ts'
import { snapshot } from './fixtures/schema.ts'
import { clearTables, createTables, execute } from './support/ddl.ts'
import { type Engine, engines, engineTitle } from './support/engines.ts'

const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'

const asA = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(A, fn)
const asB = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(B, fn)

/** The fixture schema plus the tenant pivot `project_tag` (projects → global tags). */
const schema: SchemaSnapshot = {
  ...snapshot,
  tables: {
    ...snapshot.tables,
    project_tag: {
      name: 'project_tag',
      columns: [
        { name: 'tenant_id', kind: 'uuid', nullable: false, tenant: true },
        { name: 'project_id', kind: 'uuid', nullable: false },
        { name: 'tag_id', kind: 'foreignId', nullable: false },
      ],
      indexes: [
        {
          name: 'project_tag_unique',
          columns: ['tenant_id', 'project_id', 'tag_id'],
          unique: true,
        },
      ],
    },
  },
}

/** A project with shared tags, through the tenant pivot. */
class TaggedProject extends Model('projects', { fillable: ['name', 'budget'] }) {
  tags() {
    return this.belongsToMany(SharedTag, 'project_tag', 'project_id', 'tag_id')
  }
}

/** A global tag, with the projects of the current tenant that use it. */
class SharedTag extends Model('tags', { fillable: ['name'] }) {
  projects() {
    return this.belongsToMany(TaggedProject, 'project_tag', 'tag_id', 'project_id')
  }
}

/** Project and tag ids as ORM keys (the key types the models declare). */
type ProjectKey = TaggedProject['id']
type TagKey = SharedTag['id']

const PIVOT_DDL: Readonly<Record<'postgres' | 'sqlite', string>> = {
  postgres:
    'CREATE TABLE project_tag (tenant_id uuid NOT NULL, project_id uuid NOT NULL, tag_id bigint NOT NULL, CONSTRAINT project_tag_unique UNIQUE (tenant_id, project_id, tag_id))',
  sqlite:
    'CREATE TABLE project_tag (tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, tag_id INTEGER NOT NULL, CONSTRAINT project_tag_unique UNIQUE (tenant_id, project_id, tag_id))',
}

/** ADR-0007's policy pair on `table`, FORCE RLS, as the app role (not the owner). */
const rlsOn = (table: string): readonly string[] => [
  `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY ${table}_tenant_isolation ON ${table} AS RESTRICTIVE FOR ALL USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)`,
  `CREATE POLICY ${table}_tenant_access ON ${table} AS PERMISSIVE FOR ALL USING (true) WITH CHECK (true)`,
]

/**
 * Each tenant gets one project tagged with two shared tags, B with a third tag A never uses.
 * Returns the ids the assertions need.
 */
async function seed(): Promise<{
  readonly projectA: ProjectKey
  readonly projectB: ProjectKey
  readonly eco: TagKey
  readonly fresh: TagKey
  readonly secret: TagKey
}> {
  const [eco, fresh, secret] = await Promise.all(
    ['Eco', 'New', 'B only'].map(async (name) => (await SharedTag.create({ name })).id),
  )
  if (eco === undefined || fresh === undefined || secret === undefined)
    throw new Error('seed: tags were not created')
  const projectA = await asA(async () => {
    const project = await TaggedProject.create({ name: 'Apollo', budget: '1.00' })
    await project.tags().attach([eco, fresh])
    return project.id
  })
  const projectB = await asB(async () => {
    const project = await TaggedProject.create({ name: 'Borealis', budget: '2.00' })
    await project.tags().attach([eco, secret])
    return project.id
  })
  return { projectA, projectB, eco, fresh, secret }
}

const names = (rows: readonly { readonly name: string }[]): string[] =>
  rows.map((row) => row.name).sort()

function suite(engine: Engine, rls: boolean): void {
  let connection: Connection | undefined
  let cleanup: () => Promise<void> = async () => undefined
  const db = (): Connection => {
    if (connection === undefined) throw new Error(`The ${engine.name} connection is not open.`)
    return connection
  }

  beforeAll(async () => {
    registerSchema(schema)
    configureOrm({ tenancy: { column: 'tenant_id' } })
    const opened = await engine.connect()
    connection = opened.connection
    cleanup = opened.cleanup
    await execute(connection, 'DROP TABLE IF EXISTS project_tag')
    await createTables(connection, schema)
    await execute(connection, PIVOT_DDL[engine.dialect === 'sqlite' ? 'sqlite' : 'postgres'])
    if (rls) {
      for (const statement of [
        ...rlsOn('projects'),
        ...rlsOn('project_tag'),
        `DROP ROLE IF EXISTS fw130_app`,
        'CREATE ROLE fw130_app NOLOGIN',
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO fw130_app',
        'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO fw130_app',
        'SET ROLE fw130_app',
      ])
        await execute(connection, statement)
    }
  })

  beforeEach(async () => {
    if (connection === undefined) return
    useConnection(connection)
    // Cleared as the owner (a superuser on PGlite, so RLS doesn't apply), then back to the app role.
    if (rls) await execute(db(), 'RESET ROLE')
    await execute(db(), 'DELETE FROM project_tag')
    await clearTables(db())
    if (rls) await execute(db(), 'SET ROLE fw130_app')
  })

  afterAll(async () => {
    if (connection !== undefined && rls) await execute(connection, 'RESET ROLE')
    await connection?.close()
    await cleanup()
  })

  test('include of the global side through the tenant pivot returns the linked rows (A-08)', async () => {
    const { projectA } = await seed()
    await asA(async () => {
      const project = await TaggedProject.query().with('tags').findOrFail(projectA)
      expect(names(project.tags)).toEqual(['Eco', 'New'])
      // Direct relation query from the parent: the same join, the same rule.
      const plain = await TaggedProject.findOrFail(projectA)
      expect(names(await plain.tags().get())).toEqual(['Eco', 'New'])
    })
  })

  test('the reverse direction still works and stays inside the tenant', async () => {
    const { eco } = await seed()
    await asA(async () => {
      const tag = await SharedTag.query().with('projects').findOrFail(eco)
      expect(names(tag.projects)).toEqual(['Apollo'])
    })
  })

  test('a global query with a tenant subquery (withCount, whereHas) counts only this tenant', async () => {
    await seed()
    await asA(async () => {
      const counted = await SharedTag.query().withCount('projects').orderBy('name').get()
      expect(counted.map((tag) => [tag.name, tag.projects_count])).toEqual([
        ['B only', 0],
        ['Eco', 1],
        ['New', 1],
      ])
      const used = await SharedTag.query().whereHas('projects').orderBy('name').get()
      expect(names(used)).toEqual(['Eco', 'New'])
    })
    await asB(async () => {
      const used = await SharedTag.query().whereHas('projects').orderBy('name').get()
      expect(names(used)).toEqual(['B only', 'Eco'])
    })
  })

  test("tenant A never sees B's links, whichever side it starts from", async () => {
    const { projectB, secret } = await seed()
    await asA(async () => {
      expect(await TaggedProject.query().with('tags').find(projectB)).toBeUndefined()
      const tag = await SharedTag.query().with('projects').findOrFail(secret)
      expect(tag.projects).toEqual([])
      const counts = await SharedTag.query().withCount('projects').where('id', secret).first()
      expect(counts?.projects_count).toBe(0)
    })
  })

  test('a global query that touches no tenant table runs as before, with or without a tenant', async () => {
    await seed()
    expect(names(await SharedTag.query().orderBy('name').get())).toEqual(['B only', 'Eco', 'New'])
    expect(await asA(() => SharedTag.query().count())).toBe(3)
  })
}

const covered = engines.filter(
  (engine) => engine.dialect === 'postgres' || engine.name === 'sqlite',
)

describe.each(covered)('tenant pivot → global table on $name', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () =>
    suite(engine, engine.dialect === 'postgres'),
  )
})
