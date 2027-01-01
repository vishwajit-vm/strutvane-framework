/**
 * RFC-0046 §5 in the ORM, on SQLite and (when Docker runs them) PostgreSQL, MySQL and MariaDB:
 *
 * 1. **Nested includes** (`users?include=posts.tags`): every hop allow-listed, the path's prefix
 *    loaded too, the depth capped (`include_too_deep`), each hop's access applied (a row its
 *    `view` refuses is dropped before anything under it loads).
 * 2. **`?include=*`**: the allow-listed relations, one level, capped against the allow-list's
 *    size before any access decision; `*` doesn't count against the five explicit names.
 * 3. **Costs**: an explicit one-level `hasMany` include stays uncapped; in a nested or `*`
 *    request every to-many hop is capped per parent (and reported), and all hops share the
 *    `maxIncludedRows` budget (422 `include_too_large`, never a silent cut).
 * 4. **`?withCount=`**: to-many relations only, the related list scope ANDed into the count,
 *    capped; on a list and on one record. The constrained `withCount({ … })` builder form.
 * 5. **The related list query** (`paginateRelated`): the rows one parent links to, through the
 *    relation (the foreign key, or the pivot under the tenant scope), with the related index's
 *    query parameters.
 * 6. **Tenancy**: nothing from another tenant through a nested include, a count or a related list.
 */
import { afterEach, describe, expect, test } from 'vitest'
import { StrutvaneError } from '../../../src/core/errors/errors.ts'
import { configureOrm, runWithTenant } from '../../../src/database/index.ts'
import {
  type AllowListResource,
  registerRelationAllowList,
} from '../../../src/database/orm/relation-allow-list.ts'
import type { ResourceReadAccess } from '../../../src/http/app/resource-model.ts'
import { Label } from './fixtures/app/models/label.ts'
import { Post } from './fixtures/app/models/post.ts'
import { Project } from './fixtures/app/models/project.ts'
import { Tag } from './fixtures/app/models/tag.ts'
import { Task } from './fixtures/app/models/task.ts'
import { User } from './fixtures/app/models/user.ts'
import { type Engine, engines, engineTitle, useEngine } from './support/engines.ts'
import { makePost, makeTag, makeUser } from './support/seed.ts'

const A = '0193a0b2-0000-7000-8000-00000000000a'
const B = '0193a0b2-0000-7000-8000-00000000000b'

/**
 * What `migrate` writes for the fixture models (the allow-list). `posts.author` is not in it: `users`
 * is an internal table, never includable.
 */
const ALLOW_LIST: readonly AllowListResource[] = [
  {
    table: 'users',
    relations: [
      {
        name: 'posts',
        kind: 'hasMany',
        resource: 'posts',
        foreignKey: 'author_id',
        ownerKey: 'id',
      },
    ],
  },
  {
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
  },
  {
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
  },
  {
    table: 'projects',
    relations: [
      {
        name: 'tasks',
        kind: 'hasMany',
        resource: 'tasks',
        foreignKey: 'project_id',
        ownerKey: 'id',
      },
      {
        name: 'labels',
        kind: 'belongsToMany',
        resource: 'labels',
        foreignKey: 'project_id',
        ownerKey: 'id',
        pivot: { table: 'project_label', relatedKey: 'label_id' },
      },
    ],
  },
  {
    table: 'tasks',
    relations: [
      {
        name: 'project',
        kind: 'belongsTo',
        resource: 'projects',
        foreignKey: 'project_id',
        ownerKey: 'id',
      },
    ],
  },
]

const query = (text: string): URLSearchParams => new URLSearchParams(text)

/** The rejection of a promise (or `'accepted'`). */
function outcome(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => 'accepted',
    (error: unknown) => error,
  )
}

const issue = (code: string, params: Record<string, unknown>): unknown =>
  expect.objectContaining({ issues: [expect.objectContaining({ code, params })] })

type Json = Record<string, unknown>
const json = (row: { toJSON(): unknown }): Json => row.toJSON() as Json
/** A row that is not there: `json(page.data[0] ?? blank)` reads as `{}`. */
const blank = { toJSON: (): unknown => ({}) }
const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : [])
const names = (rows: unknown, key = 'name'): unknown[] => list(rows).map((row) => row[key])

/** Access as a controller decides it: every listed path allowed, with optional row rules. */
function access(
  paths: readonly string[],
  extra: Partial<ResourceReadAccess> = {},
  visible: (path: string, record: unknown) => boolean = () => true,
): ResourceReadAccess {
  return {
    readable: undefined,
    includes: new Map(
      paths.map((path) => [
        path,
        {
          constraints: [],
          readable: undefined,
          visible: async (record: unknown) => visible(path, record),
        },
      ]),
    ),
    ...extra,
  }
}

/** Access that allows every path, `*` and count: the forms need access decided, as a controller does. */
class Everything<TValue> extends Map<string, TValue> {
  readonly #value: TValue
  constructor(value: TValue) {
    super()
    this.#value = value
  }
  override has(): boolean {
    return true
  }
  override get(): TValue {
    return this.#value
  }
}
const everything: ResourceReadAccess = {
  readable: undefined,
  includes: new Everything({ constraints: [], readable: undefined, visible: async () => true }),
  wildcard: ['posts', 'tags', 'tasks', 'labels', 'project'],
  counts: new Everything({ constraints: [] }),
}

function suite(engine: Engine): void {
  useEngine(engine)

  afterEach(() => {
    registerRelationAllowList(undefined)
    configureOrm({
      maxIncludedPerParent: 100,
      maxIncludeDepth: 2,
      maxWildcardIncludes: 10,
      maxIncludedRows: 5_000,
      maxRelationCounts: 5,
    })
  })

  /** Ada wrote One (news, tech), Two (news) and a draft; Bob wrote Three (tech). */
  async function seedBlog(): Promise<{ readonly ada: User; readonly bob: User }> {
    const ada = await makeUser('Ada')
    const bob = await makeUser('Bob')
    const news = await makeTag('news')
    const tech = await makeTag('tech')
    const one = await makePost(ada, 'One', 'published')
    const two = await makePost(ada, 'Two', 'published')
    await makePost(ada, 'Draft', 'draft')
    const three = await makePost(bob, 'Three', 'published')
    await one.tags().attach([news.id, tech.id])
    await two.tags().attach([news.id])
    await three.tags().attach([tech.id])
    registerRelationAllowList(ALLOW_LIST)
    return { ada, bob }
  }

  /** Tenant A: Apollo (tasks a-1, a-2; label urgent). Tenant B: Borealis (b-1; label secret-b). */
  async function seedProjects(): Promise<Project> {
    registerRelationAllowList(ALLOW_LIST)
    const apollo = await runWithTenant(A, async () => {
      const project = await Project.create({ name: 'Apollo', budget: '1.00' })
      await Task.create({ project_id: project.id, title: 'a-1', done: false })
      await Task.create({ project_id: project.id, title: 'a-2', done: false })
      const label = await Label.create({ name: 'urgent' })
      await project.labels().attach([label.id])
      return project
    })
    await runWithTenant(B, async () => {
      const project = await Project.create({ name: 'Borealis', budget: '2.00' })
      await Task.create({ project_id: project.id, title: 'b-1', done: false })
      const label = await Label.create({ name: 'secret-b' })
      await project.labels().attach([label.id])
    })
    return apollo
  }

  test('nested includes load every hop, with the prefix, in one query per level', async () => {
    await seedBlog()
    const page = await User.paginate(query('include=posts.tags&sort=name'), [], everything)
    const [ada, bob] = page.data.map(json)
    expect(names(ada?.['posts'], 'title').sort()).toEqual(['Draft', 'One', 'Two'])
    const one = list(ada?.['posts']).find((post) => post['title'] === 'One')
    expect(names(one?.['tags']).sort()).toEqual(['news', 'tech'])
    expect(names(list(bob?.['posts'])[0]?.['tags'])).toEqual(['tech'])
    // belongsTo then hasMany, on one record.
    await seedProjects()
    const task = await runWithTenant(A, () => Task.query().where('title', 'a-1').firstOrFail())
    await runWithTenant(A, () => Task.present(task, query('include=project.tasks'), everything))
    const project = json(task)['project'] as Json
    expect(names(project['tasks'], 'title').sort()).toEqual(['a-1', 'a-2'])
  })

  test('without access decided by a controller, `*`, nested paths and counts are refused', async () => {
    const { ada } = await seedBlog()
    // Plain app code (`Post.paginate(ctx.query, [])`) keeps the one-level includes of RFC-0009 ...
    expect(await outcome(User.paginate(query('include=posts'), []))).toBe('accepted')
    // ... and never reaches the new forms unchecked.
    expect(await outcome(User.paginate(query('include=*'), []))).toEqual(
      issue('include_not_allowed', { relation: '*' }),
    )
    expect(await outcome(User.paginate(query('include=posts.tags'), []))).toEqual(
      issue('include_not_allowed', { relation: 'posts.tags' }),
    )
    expect(await outcome(User.paginate(query('withCount=posts'), []))).toEqual(
      issue('count_not_allowed', { relation: 'posts' }),
    )
    expect(await outcome(User.present(ada, query('include=posts.tags')))).toEqual(
      issue('include_not_allowed', { relation: 'posts.tags' }),
    )
  })

  test('the depth cap: include_too_deep past maxIncludeDepth (2 by default, at most 3)', async () => {
    await seedBlog()
    for (const path of ['posts.tags.posts', 'posts.tags.', 'posts..tags'])
      expect(await outcome(User.paginate(query(`include=${path}`), [], everything))).toEqual(
        issue('include_too_deep', { max: 2 }),
      )
    configureOrm({ maxIncludeDepth: 3 })
    const page = await User.paginate(query('include=posts.tags.posts&sort=name'), [], everything)
    const one = list(json(page.data[0] ?? blank)['posts']).find((post) => post['title'] === 'One')
    const news = list(one?.['tags']).find((tag) => tag['name'] === 'news')
    expect(names(news?.['posts'], 'title').sort()).toEqual(['One', 'Two'])
    expect(() => configureOrm({ maxIncludeDepth: 4 })).toThrow(/from 1 to 3/)
    expect(() => configureOrm({ maxIncludeDepth: 0 })).toThrow(/from 1 to 3/)
  })

  test('every hop must be allow-listed; `*` can only stand at the top', async () => {
    await seedBlog()
    for (const path of ['posts.secret', 'posts.*', '.posts', 'posts.', 'posts.author'])
      expect(await outcome(User.paginate(query(`include=${path}`), [], everything))).toEqual(
        issue('include_not_allowed', { relation: path }),
      )
    // A built-in or a non-relation method on the second hop runs nothing.
    for (const path of ['posts.constructor', 'posts.__proto__', 'posts.toString'])
      expect(await outcome(User.paginate(query(`include=${path}`), [], everything))).toEqual(
        issue('include_not_allowed', { relation: path }),
      )
  })

  test('`*` expands to the allow-listed relations, one level, combinable with paths', async () => {
    await seedProjects()
    const page = await runWithTenant(A, () => Project.paginate(query('include=*'), [], everything))
    const apollo = json(page.data[0] ?? blank)
    expect(names(apollo['tasks'], 'title').sort()).toEqual(['a-1', 'a-2'])
    expect(names(apollo['labels'])).toEqual(['urgent'])
    // One level: the tasks' project is not loaded.
    expect(list(apollo['tasks'])[0]?.['project']).toBeUndefined()
    const combined = await runWithTenant(A, () =>
      Project.paginate(query('include=*,tasks.project'), [], everything),
    )
    const tasks = list(json(combined.data[0] ?? blank)['tasks'])
    expect(tasks.map((task) => (task['project'] as Json)['name'])).toEqual(['Apollo', 'Apollo'])
    // With access decided, `*` stands for the relations the controller cleared.
    const cleared = await runWithTenant(A, () =>
      Project.paginate(query('include=*'), [], access(['labels'], { wildcard: ['labels'] })),
    )
    expect(json(cleared.data[0] ?? blank)['tasks']).toBeUndefined()
    expect(names(json(cleared.data[0] ?? blank)['labels'])).toEqual(['urgent'])
    // `*` turned off by the controller (no `wildcard`): 422, like an unknown name.
    expect(
      await outcome(runWithTenant(A, () => Project.paginate(query('include=*'), [], access([])))),
    ).toEqual(issue('include_not_allowed', { relation: '*' }))
  })

  test('`*` is capped against the allow-list size, before any access decision', async () => {
    await seedProjects()
    configureOrm({ maxWildcardIncludes: 1 })
    // Projects allow-list two relations: refused whatever the caller may see (even none).
    for (const decided of [undefined, access([], { wildcard: [] })])
      expect(
        await outcome(runWithTenant(A, () => Project.paginate(query('include=*'), [], decided))),
      ).toEqual(issue('too_many_includes', { max: 1 }))
    expect((await Tag.paginate(query('include=*'), [], everything)).data).toEqual([])
    expect(() => configureOrm({ maxWildcardIncludes: 51 })).toThrow(/from 1 to 50/)
  })

  test('five explicit paths at most; `*` does not count against them', async () => {
    await seedBlog()
    expect(await outcome(Post.paginate(query('include=a,b,c,d,e,f'), [], everything))).toEqual(
      issue('too_many_includes', { max: 5 }),
    )
    // Five names plus `*`: judged name by name, not refused as too many.
    const error = await outcome(
      Post.paginate(query('include=*,tags,tags.posts,x1,x2,x3'), [], everything),
    )
    expect(JSON.stringify(error)).not.toContain('too_many_includes')
    expect(error).toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ code: 'include_not_allowed' })]),
    })
    expect(
      (await Post.paginate(query('include=*,tags,tags.posts'), [], everything)).data,
    ).toHaveLength(4)
  })

  test('a hop refused by access is not allowed; a row its view refuses is dropped with its subtree', async () => {
    await seedBlog()
    // The controller cleared `posts` but not `posts.tags`.
    expect(
      await outcome(User.paginate(query('include=posts.tags'), [], access(['posts']))),
    ).toEqual(issue('include_not_allowed', { relation: 'posts.tags' }))
    // `view` refuses drafts on the posts hop, and the news tag on the tags hop.
    const seenTags: unknown[] = []
    const page = await User.paginate(
      query('include=posts.tags&sort=name'),
      [],
      access(['posts', 'posts.tags'], {}, (path, record) => {
        const row = record as { status?: string; name?: string; id?: unknown }
        if (path === 'posts') return row.status !== 'draft'
        seenTags.push(row.name)
        return row.name !== 'news'
      }),
    )
    const ada = json(page.data[0] ?? blank)
    expect(names(ada['posts'], 'title').sort()).toEqual(['One', 'Two'])
    for (const post of list(ada['posts'])) expect(names(post['tags'])).not.toContain('news')
    // The draft had no tags, but its subtree was never even asked for: only kept posts' tags.
    expect(seenTags.sort()).toEqual(['news', 'news', 'tech', 'tech'])
  })

  test('readable fields apply per hop', async () => {
    await seedBlog()
    const decided: ResourceReadAccess = {
      readable: undefined,
      includes: new Map([
        ['posts', { constraints: [], readable: ['id', 'title'], visible: async () => true }],
        ['posts.tags', { constraints: [], readable: ['id'], visible: async () => true }],
      ]),
    }
    const page = await User.paginate(query('include=posts.tags&sort=name'), [], decided)
    const post = list(json(page.data[0] ?? blank)['posts'])[0] ?? {}
    expect(Object.keys(post).sort()).toEqual(['id', 'tags', 'title'])
    for (const tag of list(post['tags'])) expect(Object.keys(tag)).toEqual(['id'])
  })

  test('an explicit one-level hasMany stays uncapped; nested and `*` cap every to-many hop', async () => {
    const ada = await makeUser('Ada')
    for (const title of ['p1', 'p2', 'p3', 'p4', 'p5']) await makePost(ada, title, 'published')
    const bob = await makeUser('Bob')
    await makePost(bob, 'b1', 'published')
    registerRelationAllowList(ALLOW_LIST)
    configureOrm({ maxIncludedPerParent: 2 })
    const plain = await User.paginate(query('include=posts&sort=name'), [], everything)
    expect(names(json(plain.data[0] ?? blank)['posts'], 'title')).toHaveLength(5)
    expect(plain.meta['truncated']).toBeUndefined()
    for (const include of ['posts.tags', '*']) {
      const page = await User.paginate(query(`include=${include}&sort=name`), [], everything)
      // In primary-key order, never starving Bob.
      expect(page.data.map((row) => names(json(row)['posts'], 'title'))).toEqual([
        ['p1', 'p2'],
        ['b1'],
      ])
      expect(page.meta['truncated']).toEqual(['posts'])
    }
    const one = await User.present(ada, query('include=posts.tags'), everything)
    expect(one.truncated).toEqual(['posts'])
  })

  test('the row budget: include_too_large past maxIncludedRows, only for nested and `*`', async () => {
    const { ada } = await seedBlog()
    configureOrm({ maxIncludedRows: 4 })
    // Ada 3 posts + Bob 1 = 4 rows, then 4 tag links: 8 > 4.
    const error = await outcome(User.paginate(query('include=posts.tags'), [], everything))
    expect(error).toBeInstanceOf(StrutvaneError)
    expect(error).toMatchObject({ code: 'include_too_large', params: { max: 4 } })
    expect(await outcome(User.present(ada, query('include=posts.tags'), everything))).toMatchObject(
      {
        code: 'include_too_large',
      },
    )
    // A one-level explicit include keeps its old behaviour: no budget.
    expect(await outcome(User.paginate(query('include=posts'), [], everything))).toBe('accepted')
    configureOrm({ maxIncludedRows: 8 })
    expect(await outcome(User.paginate(query('include=posts.tags'), [], everything))).toBe(
      'accepted',
    )
    expect(() => configureOrm({ maxIncludedRows: 50_001 })).toThrow(/from 1 to 50,000/)
  })

  test('the budget counts rows kept, not rows read past a parent’s cap', async () => {
    const ada = await makeUser('Ada')
    const bob = await makeUser('Bob')
    const cy = await makeUser('Cy')
    for (let index = 0; index < 30; index += 1) await makePost(ada, `a${index}`, 'published')
    await makePost(bob, 'b1', 'published')
    await makePost(cy, 'c1', 'published')
    registerRelationAllowList(ALLOW_LIST)
    // Ada alone has six times the budget (the old count of rows read refused this); each parent
    // keeps at most 2, 4 rows in all.
    configureOrm({ maxIncludedPerParent: 2, maxIncludedRows: 5 })
    const page = await User.paginate(query('include=posts.tags&sort=name'), [], everything)
    expect(page.data.map((row) => names(json(row)['posts'], 'title'))).toEqual([
      ['a0', 'a1'],
      ['b1'],
      ['c1'],
    ])
    expect(page.meta['truncated']).toEqual(['posts'])
    // Past the budget in rows actually shown: refused.
    configureOrm({ maxIncludedRows: 3 })
    expect(
      await outcome(User.paginate(query('include=posts.tags&sort=name'), [], everything)),
    ).toMatchObject({ code: 'include_too_large' })
  })

  test('withCount: to-many relations, the related scope in the count, capped', async () => {
    await seedBlog()
    const page = await User.paginate(query('withCount=posts&sort=name'), [], everything)
    expect(page.data.map((row) => json(row)['posts_count'])).toEqual([3, 1])
    // The related list scope (published only) is ANDed into the count.
    const scoped = await User.paginate(
      query('withCount=posts&sort=name'),
      [],
      access([], {
        counts: new Map([['posts', { constraints: [{ column: 'status', equals: 'published' }] }]]),
      }),
    )
    expect(scoped.data.map((row) => json(row)['posts_count'])).toEqual([2, 1])
    // Readable fields don't hide the count.
    const narrow = await User.paginate(
      query('withCount=posts&fields=name&sort=name'),
      [],
      everything,
    )
    expect(Object.keys(json(narrow.data[0] ?? blank)).sort()).toEqual(['id', 'name', 'posts_count'])
    // A belongsTo, an unknown name and a name access didn't clear are refused alike.
    for (const name of ['author', 'nope', 'constructor'])
      expect(await outcome(Post.paginate(query(`withCount=${name}`), [], everything))).toEqual(
        issue('count_not_allowed', { relation: name }),
      )
    expect(
      await outcome(Post.paginate(query('withCount=tags'), [], access([], { counts: new Map() }))),
    ).toEqual(issue('count_not_allowed', { relation: 'tags' }))
    configureOrm({ maxRelationCounts: 1 })
    expect(await outcome(Post.paginate(query('withCount=tags,tags2'), [], everything))).toEqual(
      issue('too_many_counts', { max: 1 }),
    )
    expect(() => configureOrm({ maxRelationCounts: 21 })).toThrow(/from 1 to 20/)
  })

  test('withCount on one record, and the duplicate parameter is refused', async () => {
    const { ada } = await seedBlog()
    await User.present(ada, query('withCount=posts'), everything)
    expect(json(ada)['posts_count']).toBe(3)
    const post = await Post.query().where('title', 'One').firstOrFail()
    await Post.present(
      post,
      query('withCount=tags'),
      access([], {
        counts: new Map([['tags', { constraints: [{ column: 'name', equals: 'news' }] }]]),
      }),
    )
    expect(json(post)['tags_count']).toBe(1)
    expect(
      await outcome(User.paginate(query('withCount=posts&withCount=posts'), [], everything)),
    ).toEqual(issue('duplicate_parameter', { name: 'withCount' }))
  })

  test('the constrained withCount builder form', async () => {
    await seedBlog()
    const rows = await User.query()
      .withCount({ posts: (posts) => posts.where('status', 'draft') })
      .orderBy('name')
      .get()
    expect(rows.map((row) => row.posts_count)).toEqual([1, 0])
    expect(() => User.query().withCount({ posts: 'draft' } as never)).toThrow(/must be a function/)
  })

  test('the related list query: one parent’s rows, with the related index’s parameters', async () => {
    const { ada } = await seedBlog()
    const page = await User.paginateRelated(
      ada,
      'posts',
      query('sort=-title&page[total]=true'),
      [],
      everything,
    )
    expect(page.data.map((row) => json(row)['title'])).toEqual(['Two', 'One', 'Draft'])
    expect(page.meta['page']).toMatchObject({ total: 3 })
    const filtered = await User.paginateRelated(
      ada,
      'posts',
      query('filter[status][eq]=published&include=tags&withCount=tags&sort=title'),
      [],
      everything,
    )
    expect(filtered.data.map((row) => [json(row)['title'], json(row)['tags_count']])).toEqual([
      ['One', 2],
      ['Two', 1],
    ])
    expect(names(json(filtered.data[0] ?? blank)['tags']).sort()).toEqual(['news', 'tech'])
    // The related policy's list scope narrows it further.
    const scoped = await User.paginateRelated(ada, 'posts', query(''), [
      { column: 'status', equals: 'draft' },
    ])
    expect(scoped.data.map((row) => json(row)['title'])).toEqual(['Draft'])
    // belongsToMany, through the pivot.
    const one = await Post.query().where('title', 'One').firstOrFail()
    const tags = await Post.paginateRelated(one, 'tags', query('sort=name'), [], everything)
    expect(tags.data.map((row) => json(row)['name'])).toEqual(['news', 'tech'])
    // The related model's query rules: an unknown parameter is 422.
    expect(
      await outcome(User.paginateRelated(ada, 'posts', query('nope=1'), [], everything)),
    ).toEqual(issue('unknown_parameter', { name: 'nope' }))
  })

  test('the related list query refuses belongsTo, unlisted names and foreign parents', async () => {
    const { ada } = await seedBlog()
    const post = await Post.query().where('title', 'One').firstOrFail()
    for (const relation of ['author', 'secret', 'constructor'])
      expect(
        await outcome(Post.paginateRelated(post, relation, query(''), [], everything)),
      ).toMatchObject({
        code: 'unknown_relation',
      })
    expect(
      await outcome(User.paginateRelated(post, 'posts', query(''), [], everything)),
    ).toMatchObject({
      code: 'not_a_model',
    })
    expect(await outcome(User.paginateRelated(ada, 'posts', query(''), [], everything))).toBe(
      'accepted',
    )
  })

  test('tenancy: nested includes, counts and related lists never cross tenants', async () => {
    registerRelationAllowList(ALLOW_LIST)
    const apollo = await runWithTenant(A, async () => {
      const project = await Project.create({ name: 'Apollo', budget: '1.00' })
      await Task.create({ project_id: project.id, title: 'a-task', done: false })
      const label = await Label.create({ name: 'urgent' })
      await project.labels().attach([label.id])
      return project
    })
    await runWithTenant(B, async () => {
      const project = await Project.create({ name: 'Borealis', budget: '2.00' })
      await Task.create({ project_id: project.id, title: 'b-task', done: false })
      await Task.create({ project_id: project.id, title: 'b-task-2', done: false })
      const label = await Label.create({ name: 'secret-b' })
      await project.labels().attach([label.id])
    })
    const seen = await runWithTenant(A, () =>
      Project.paginate(
        query('include=tasks.project,labels&withCount=tasks,labels'),
        [],
        everything,
      ),
    )
    expect(seen.data).toHaveLength(1)
    const row = json(seen.data[0] ?? blank)
    expect(names(row['tasks'], 'title')).toEqual(['a-task'])
    expect(((list(row['tasks'])[0]?.['project'] ?? {}) as Json)['name']).toBe('Apollo')
    expect(names(row['labels'])).toEqual(['urgent'])
    expect([row['tasks_count'], row['labels_count']]).toEqual([1, 1])
    const tasks = await runWithTenant(A, () =>
      Project.paginateRelated(apollo, 'tasks', query(''), [], everything),
    )
    expect(tasks.data.map((task) => json(task)['title'])).toEqual(['a-task'])
    const labels = await runWithTenant(A, () =>
      Project.paginateRelated(apollo, 'labels', query(''), [], everything),
    )
    expect(labels.data.map((label) => json(label)['name'])).toEqual(['urgent'])
    // Tenant B asking for A's project through the relation sees nothing of it.
    const crossed = await runWithTenant(B, () =>
      Project.paginateRelated(apollo, 'labels', query(''), [], everything),
    )
    expect(crossed.data).toEqual([])
  })
}

describe.each(engines)('related queries on $name (RFC-0046 §5)', (engine) => {
  describe.skipIf(engine.skipped !== undefined)(engineTitle(engine), () => suite(engine))
})
