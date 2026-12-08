/**
 * RFC-0009 as accepted (2026-12-06): what the running ORM may include, on every engine.
 *
 * 1. **The allow-list decides.** `node strut migrate` writes the relations into
 *    `.strutvane/resources.json`; without that list nothing is includable (fail closed).
 * 2. **No identifier parsing at runtime.** A model bundled and minified by a real bundler
 *    (rolldown, the one under `tsdown`) has its classes renamed (`Tag` → `t`) and its quotes
 *    changed; its relations are still found by shape and still includable.
 * 3. **Drift can never widen includes.** A model edited without re-running `migrate` (another
 *    shape, other keys, a new relation method) is refused, and each drift is warned about once.
 * 4. **The per-parent cap** on `belongsToMany` includes (`maxIncludedPerParent`) is enforced in a
 *    bounded number of rows, never starves another parent, and reports the cut.
 * 5. **Tenancy on the pivot:** a tenant's include never shows another tenant's links.
 * 6. **Attack names:** a request naming a non-relation method (`sendInvoice`), a built-in
 *    (`constructor`, `__proto__`, `toString`) or a method that is not allow-listed gets 422 and
 *    nothing runs.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'rolldown'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { configureOrm, Model, runWithTenant } from '../../../src/database/index.ts'
import {
  type AllowListResource,
  registerRelationAllowList,
} from '../../../src/database/orm/relation-allow-list.ts'
import { listForRequest, type ResourceSource } from '../../../src/database/orm/resource.ts'
import { Label } from './fixtures/app/models/label.ts'
import { Post } from './fixtures/app/models/post.ts'
import { Project } from './fixtures/app/models/project.ts'
import { Tag } from './fixtures/app/models/tag.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeTag, makeUser } from './support/seed.ts'

const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'

/** What `migrate` writes for the fixture models (the allow-list). */
const POSTS: AllowListResource = {
  table: 'posts',
  relations: [
    {
      name: 'tags',
      kind: 'belongsToMany',
      resource: 'tags',
      foreignKey: 'post_id',
      ownerKey: 'id',
      pivot: { table: 'post_tag', relatedKey: 'tag_id' },
    },
  ],
}
const TAGS: AllowListResource = {
  table: 'tags',
  relations: [
    {
      name: 'posts',
      kind: 'belongsToMany',
      resource: 'posts',
      foreignKey: 'tag_id',
      ownerKey: 'id',
      pivot: { table: 'post_tag', relatedKey: 'post_id' },
    },
  ],
}
const PROJECTS: AllowListResource = {
  table: 'projects',
  relations: [
    {
      name: 'labels',
      kind: 'belongsToMany',
      resource: 'labels',
      foreignKey: 'project_id',
      ownerKey: 'id',
      pivot: { table: 'project_label', relatedKey: 'label_id' },
    },
  ],
}

const query = (text: string): URLSearchParams => new URLSearchParams(text)

/** A model class as a generated API uses it (the `ResourceController` contract). */
interface Listing {
  paginate(query: URLSearchParams, constraints: readonly never[]): Promise<unknown>
}

/** The error of a refused include (or `'accepted'`). */
async function refused(model: Listing, include: string): Promise<unknown> {
  return model.paginate(query(`include=${include}`), []).then(
    () => 'accepted',
    (error: unknown) => error,
  )
}

const includeNotAllowed = (relation: string): unknown =>
  expect.objectContaining({
    issues: [expect.objectContaining({ code: 'include_not_allowed', params: { relation } })],
  })

/** Calls of methods that must never run from a request. */
const sideEffects: string[] = []

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

/**
 * Bundle and minify two model files with rolldown (what `tsdown` uses), import the result and
 * return its classes. Their names and identifiers are whatever the minifier chose.
 */
async function minifiedModels(): Promise<{
  readonly post: ResourceSource
  readonly tag: ResourceSource
  readonly code: string
}> {
  const dir = mkdtempSync(join(tmpdir(), 'sv-minified-'))
  folders.push(dir)
  writeFileSync(
    join(dir, 'tag.ts'),
    `import { Model } from 'fw'
import { Post } from './post.ts'
export class Tag extends Model('tags', { fillable: ['name'] }) {
  /** Posts with this tag. */
  posts() { return this.belongsToMany(Post, 'post_tag') }
}
`,
  )
  writeFileSync(
    join(dir, 'post.ts'),
    `import { Model } from 'fw'
import { Tag } from './tag.ts'
export class Post extends Model('posts', { fillable: ['title', 'status'] }) {
  tags(): unknown {
    // the pivot table
    return this.belongsToMany(Tag, 'post_tag')
  }
}
`,
  )
  const result = await build({
    cwd: dir,
    input: { models: join(dir, 'post.ts'), tag: join(dir, 'tag.ts') },
    external: ['fw'],
    write: false,
    logLevel: 'silent',
    output: { format: 'esm', minify: true },
  })
  const framework = pathToFileURL(resolve('src/database/index.ts')).href
  const chunks = result.output.filter((item) => item.type === 'chunk')
  for (const chunk of chunks)
    writeFileSync(
      join(dir, chunk.fileName),
      chunk.code.replaceAll('"fw"', JSON.stringify(framework)),
    )
  const code = chunks.map((chunk) => chunk.code).join('\n')
  const posts: Record<string, unknown> = await import(pathToFileURL(join(dir, 'models.js')).href)
  const tags: Record<string, unknown> = await import(pathToFileURL(join(dir, 'tag.js')).href)
  return {
    post: posts['Post'] as ResourceSource,
    tag: tags['Tag'] as ResourceSource,
    code,
  }
}

function suite(engine: Engine): void {
  useEngine(engine)

  afterEach(() => {
    registerRelationAllowList(undefined)
    configureOrm({ maxIncludedPerParent: 100 })
  })

  /** Two posts: "One" with news + tech, "Two" with news. */
  async function seedBlog(): Promise<{ readonly one: Post; readonly two: Post }> {
    const ada = await makeUser('Ada')
    const news = await makeTag('news')
    const tech = await makeTag('tech')
    const one = await makePost(ada, 'One', 'published')
    const two = await makePost(ada, 'Two', 'published')
    await one.tags().attach([news.id, tech.id])
    await two.tags().attach([news.id])
    return { one, two }
  }

  const tagNames = (row: unknown): string[] =>
    ((row as { tags: { name: string }[] }).tags ?? []).map((tag) => tag.name).sort()

  test('no allow-list, no includes (fail closed); with it, belongsToMany includes work', async () => {
    await seedBlog()
    expect(await refused(Post, 'tags')).toEqual(includeNotAllowed('tags'))
    registerRelationAllowList([POSTS, TAGS])
    const page = await Post.paginate(query('include=tags&sort=title'), [])
    expect(
      page.data.map((row) => [row.toJSON() as { title: string }].map((r) => r.title)[0]),
    ).toEqual(['One', 'Two'])
    expect(page.data.map((row) => tagNames(row.toJSON()))).toEqual([['news', 'tech'], ['news']])
    expect(page.meta['truncated']).toBeUndefined()
    const tags = await Tag.paginate(query('include=posts&sort=name'), [])
    expect(
      tags.data.map((row) =>
        ((row.toJSON() as unknown as { posts: { title: string }[] }).posts ?? [])
          .map((p) => p.title)
          .sort(),
      ),
    ).toEqual([['One', 'Two'], ['One']])
  })

  test('a minified bundle (renamed classes, other quotes) still finds and includes its relations', async () => {
    await seedBlog()
    const { post, tag, code } = await minifiedModels()
    // The minifier really renamed the classes inside the methods: no `Tag` in `tags()`.
    const method = Reflect.get(Reflect.get(post, 'prototype') as object, 'tags') as () => unknown
    const source = Function.prototype.toString.call(method)
    expect(source).toMatch(/^tags\(\)\{return this\.belongsToMany\(\w+,`post_tag`\)\}$/)
    expect(source).not.toContain('Tag')
    expect(code).not.toContain('belongsToMany(Tag')
    expect(post.relationNames()).toEqual(['tags'])
    expect(tag.relationNames()).toEqual(['posts'])
    registerRelationAllowList([POSTS, TAGS])
    const page = await listForRequest(post, query('include=tags'), [])
    expect(page.data.map((row) => tagNames(row.toJSON())).sort()).toEqual([
      ['news'],
      ['news', 'tech'],
    ])
  })

  test('drift: a model edited without migrate can never widen includes, and is warned about once', async () => {
    await seedBlog()
    const warnings: string[] = []
    // Another shape (an extra statement): it would still work in code, but is not includable.
    class Audited extends Model('posts', { fillable: ['title'] }) {
      tags() {
        sideEffects.push('audited')
        return this.belongsToMany(Tag, 'post_tag')
      }
    }
    // Same name, other keys than the allow-list says.
    class Swapped extends Model('posts', { fillable: ['title'] }) {
      tags() {
        return this.belongsToMany(Tag, 'post_tag', 'tag_id', 'post_id')
      }
    }
    // A new relation method `migrate` never saw, and the allow-listed one gone.
    class Added extends Model('posts', { fillable: ['title'] }) {
      labels() {
        return this.belongsToMany(Tag, 'post_tag')
      }
    }
    registerRelationAllowList([POSTS], { warn: (message) => warnings.push(message) })
    sideEffects.length = 0
    for (const model of [Audited, Swapped, Added] as const) {
      expect(await refused(model, 'tags')).toEqual(includeNotAllowed('tags'))
      expect(await refused(model, 'tags')).toEqual(includeNotAllowed('tags'))
    }
    expect(await refused(Added, 'labels')).toEqual(includeNotAllowed('labels'))
    expect(sideEffects).toEqual([])
    // The refused-include hint (once per table) is tested on its own below.
    const drift = warnings.filter((warning) => warning.includes('resources.json'))
    expect(drift).toHaveLength(3)
    expect(drift).toEqual(warnings.filter((warning) => !warning.startsWith('An ?include=')))
    expect(drift[0]).toMatch(
      /^Audited\.tags\(\) is listed in \.strutvane\/resources\.json, but the method is missing or no longer one/,
    )
    expect(drift[1]).toContain('Swapped.tags()')
    expect(drift[1]).toContain(
      'while the allow-list says belongsToMany tags (post_id → id via post_tag.tag_id)',
    )
    expect(drift[2]).toContain('Added.tags()')
    for (const warning of drift) expect(warning).toContain('Run node strut migrate')
    // The unchanged model is still fine.
    expect((await Post.paginate(query('include=tags'), [])).data).toHaveLength(2)
  })

  test('the per-parent cap: bounded, never starving another parent, and reported', async () => {
    const ada = await makeUser('Ada')
    const tags = []
    for (const name of ['t1', 't2', 't3', 't4', 't5']) tags.push(await makeTag(name))
    const ids = tags.map((tag) => tag.id)
    const busy = await makePost(ada, 'A busy', 'published')
    const single = await makePost(ada, 'B single', 'published')
    const pair = await makePost(ada, 'C pair', 'published')
    await busy.tags().attach(ids)
    await single.tags().attach(ids.slice(0, 1))
    await pair.tags().attach(ids.slice(3, 5))
    registerRelationAllowList([POSTS])
    configureOrm({ maxIncludedPerParent: 2 })
    // 3 parents × 2 + 1 = 7 rows in the first query; 8 links exist, so the last parent is loaded
    // on its own instead of being starved by the busy one.
    const page = await Post.paginate(query('include=tags&sort=title'), [])
    expect(page.data.map((row) => tagNames(row.toJSON()))).toEqual([
      ['t1', 't2'],
      ['t1'],
      ['t4', 't5'],
    ])
    expect(page.meta['truncated']).toEqual(['tags'])
    // A page without a busy parent is not cut.
    const calm = await Post.paginate(query('include=tags&filter[title][eq]=C pair'), [])
    expect(calm.meta['truncated']).toBeUndefined()
    // One record: the same cap, reported for the header.
    const shown = await Post.present(busy, query('include=tags'))
    expect(shown.truncated).toEqual(['tags'])
    expect(tagNames(busy.toJSON())).toEqual(['t1', 't2'])
    expect((await Post.present(pair, query('include=tags'))).truncated).toEqual([])
    expect(() => configureOrm({ maxIncludedPerParent: 0 })).toThrow(/at least 1/)
  })

  test('tenancy on the pivot: a tenant never sees another tenant’s links through an include', async () => {
    registerRelationAllowList([PROJECTS])
    await runWithTenant(A, async () => {
      const project = await Project.create({ name: 'Apollo', budget: '1.00' })
      const label = await Label.create({ name: 'urgent' })
      await project.labels().attach([label.id])
    })
    await runWithTenant(B, async () => {
      const project = await Project.create({ name: 'Borealis', budget: '2.00' })
      const mine = await Label.create({ name: 'secret-b' })
      await project.labels().attach([mine.id])
    })
    const seen = await runWithTenant(A, () => Project.paginate(query('include=labels'), []))
    expect(
      seen.data.map((row) =>
        (row.toJSON() as unknown as { labels: { name: string }[] }).labels.map((l) => l.name),
      ),
    ).toEqual([['urgent']])
    const seenB = await runWithTenant(B, () => Project.paginate(query('include=labels'), []))
    expect(
      seenB.data.map((row) =>
        (row.toJSON() as unknown as { labels: { name: string }[] }).labels.map((l) => l.name),
      ),
    ).toEqual([['secret-b']])
  })

  test('attack names: non-relations, built-ins and unlisted methods are 422, and never run', async () => {
    await seedBlog()
    class Billing extends Model('posts', { fillable: ['title'] }) {
      tags() {
        return this.belongsToMany(Tag, 'post_tag')
      }
      sendInvoice() {
        sideEffects.push('sendInvoice')
        return this.belongsToMany(Tag, 'post_tag')
      }
      deleteEverything() {
        sideEffects.push('deleteEverything')
        return undefined
      }
    }
    // Even an allow-list that names them (a tampered resources.json) can't make them run: the
    // shape check refuses both before anything is called.
    registerRelationAllowList([
      {
        table: 'posts',
        relations: [
          ...POSTS.relations,
          { ...POSTS.relations[0], name: 'sendInvoice' } as AllowListResource['relations'][number],
          {
            ...POSTS.relations[0],
            name: 'deleteEverything',
          } as AllowListResource['relations'][number],
        ],
      },
    ])
    sideEffects.length = 0
    for (const name of [
      'sendInvoice',
      'deleteEverything',
      'constructor',
      '__proto__',
      'toString',
      'hasOwnProperty',
      'save',
      'delete',
      'prototype',
    ])
      expect(await refused(Billing, name)).toEqual(includeNotAllowed(name))
    expect(sideEffects).toEqual([])
    expect((await Billing.paginate(query('include=tags'), [])).data).toHaveLength(2)
  })

  test('a refused include: a short message for the client, the fix hint logged once per model', async () => {
    await seedBlog()
    const warnings: string[] = []
    registerRelationAllowList([POSTS, TAGS], { warn: (message) => warnings.push(message) })
    for (const name of ['lines', 'secretThing', 'lines', 'other'])
      expect(await refused(Post, name)).toEqual(
        expect.objectContaining({
          issues: [
            {
              path: ['query', 'include'],
              code: 'include_not_allowed',
              params: { relation: name },
            },
          ],
        }),
      )
    await refused(Tag, 'nope')
    // One hint per model, whatever names a client sends, and none of the names in it.
    expect(warnings).toEqual([
      expect.stringMatching(/^An \?include= on Post \(posts\) was refused\. An include works only/),
      expect.stringMatching(/^An \?include= on Tag \(tags\) was refused\./),
    ])
    for (const warning of warnings) {
      expect(warning).toContain('node strut migrate has run since it was added')
      expect(warning).not.toMatch(/lines|secretThing|other|nope/)
    }
  })
}

describe.each(engines)('relation allow-list on $name (RFC-0009)', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})
