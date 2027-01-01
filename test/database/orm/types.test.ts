/**
 * Type-level tests. `npm test` runs `tsc` first: every `expectTypeOf` must hold and every
 * `@ts-expect-error` line must really be an error, or the run fails before Vitest starts.
 *
 * The checks live in functions that are never called: they exist to be compiled, not run
 * (several of them would rightly throw at runtime).
 */
import { describe, expectTypeOf, test } from 'vitest'
import {
  avg,
  type BelongsTo,
  bucket,
  type Connection,
  configureOrm,
  count,
  db,
  type HasMany,
  type JsonOf,
  Model,
  min,
  type Page,
  type RelationKind,
  type RelationShape,
  sum,
} from '../../../src/database/index.ts'
import type { ResourcePresentation } from '../../../src/index.ts'
import { Order } from './fixtures/app/models/order.ts'
import { Post, type PostMeta } from './fixtures/app/models/post.ts'
import { Project } from './fixtures/app/models/project.ts'
import type { Tag } from './fixtures/app/models/tag.ts'
import { User } from './fixtures/app/models/user.ts'

/** A model that never declared `fillable`. */
class Bare extends Model('tags') {}

async function columnsAndValues(): Promise<void> {
  Post.query()
    .where('status', 'published')
    .where('view_count', '>', 3)
    .whereNull('body')
    .orderBy('created_at', 'desc')
  // @ts-expect-error: no column "titel" (typo)
  Post.query().where('titel', 'x')
  // @ts-expect-error: "archived" is not one of the enum values
  Post.query().where('status', 'archived')
  // @ts-expect-error: view_count is a number
  Post.query().where('view_count', 'many')
  // @ts-expect-error: title is NOT NULL, so comparing it with null is a mistake
  Post.query().where('title', null)
  // @ts-expect-error: unknown sort column
  Post.query().orderBy('popularity')
  // @ts-expect-error: whereIn values must match the column
  Post.query().whereIn('id', ['1'])
  // @ts-expect-error: the primary key of posts is a number
  await Post.find('1')
  await Project.find('0193a0b2-0000-7000-8000-00000000000a')
}

async function pivotKeys(): Promise<void> {
  const project = await Project.findOrFail('0193a0b2-0000-7000-8000-00000000000a')
  await project.labels().attach([1, 2])
  await project.labels().detach([1])
  await project.labels().sync([3])
  // @ts-expect-error: labels have numeric keys
  await project.labels().attach(['1'])
  // @ts-expect-error: an object is not a key
  await project.labels().detach([{ id: 1 }])
  // @ts-expect-error: a list of lists is not a list of keys
  await project.labels().sync([[1]])
  const post = await Post.findOrFail(1)
  // @ts-expect-error: tags have numeric keys, not UUIDs
  await post.tags().attach(['0193a0b2-0000-7000-8000-00000000000a'])
}

async function massAssignment(): Promise<void> {
  await User.create({ name: 'Ada', email: 'ada@example.test' })
  // @ts-expect-error: is_admin is not fillable
  await User.create({ name: 'Ada', email: 'ada@example.test', is_admin: true })
  // @ts-expect-error: secrets are not fillable on this model (the seed sets them with forceFill)
  await User.create({ name: 'Ada', email: 'ada@example.test', password: 'x' })
  // @ts-expect-error: name is required
  await User.create({ email: 'ada@example.test' })
  // @ts-expect-error: tenant_id is never fillable, not even with forceCreate
  await Project.forceCreate({ name: 'x', tenant_id: 'y' })
  // @ts-expect-error: a model without `fillable` can't use create() at all (use forceCreate)
  await Bare.create({ name: 'news' })
  await Bare.forceCreate({ name: 'news' })
}

async function resultsAndCasts(): Promise<void> {
  const posts = await Post.query().where('status', 'published').get()
  expectTypeOf(posts).toEqualTypeOf<Post[]>()
  expectTypeOf(await Post.query().first()).toEqualTypeOf<Post | undefined>()
  expectTypeOf(await Post.findOrFail(1)).toEqualTypeOf<Post>()
  const post = await Post.findOrFail(1)
  expectTypeOf(post.title).toEqualTypeOf<string>()
  expectTypeOf(post.status).toEqualTypeOf<'draft' | 'published'>()
  expectTypeOf(post.created_at).toEqualTypeOf<Date | null>()
  // The JSON column has the type declared by the model cast, not a generic JSON value.
  expectTypeOf(post.meta).toEqualTypeOf<PostMeta | null>()
  expectTypeOf(post.isPublished).toEqualTypeOf<boolean>()
  expectTypeOf(await Project.query().paginate(10)).toEqualTypeOf<Page<Project>>()
  // Scopes are typed methods, arguments included.
  await Post.query().published().ofStatus('draft').get()
  // @ts-expect-error: not a valid status for the scope's parameter
  Post.query().ofStatus('archived')
}

async function relations(): Promise<void> {
  const post = await Post.findOrFail(1)
  expectTypeOf(post.author()).toEqualTypeOf<BelongsTo<typeof User>>()
  const user = await User.findOrFail(1)
  expectTypeOf(user.posts()).toEqualTypeOf<HasMany<typeof Post>>()
  const withAuthor = await Post.query().with('author').firstOrFail()
  expectTypeOf(withAuthor.author).toEqualTypeOf<User | null>()
  const deep = await User.query().with('posts.tags').firstOrFail()
  expectTypeOf(deep.posts[0]?.tags).toEqualTypeOf<Tag[] | undefined>()
  expectTypeOf(deep.posts[0]?.title).toEqualTypeOf<string | undefined>()
  const counted = await User.query().withCount('posts').firstOrFail()
  expectTypeOf(counted.posts_count).toEqualTypeOf<number>()
  await User.query()
    .with({ posts: (query) => query.where('status', 'draft') })
    .get()
  // @ts-expect-error: no relation "autor"
  Post.query().with('autor')
  // @ts-expect-error: save() is a method, not a relation
  Post.query().with('save')
  // @ts-expect-error: the constraint is typed with the related model's columns
  User.query().with({ posts: (query) => query.where('email', 'x') })
  // @ts-expect-error: whereHas constraints are typed too
  User.query().whereHas('posts', (query) => query.where('status', 'archived'))
  // @ts-expect-error: before loading, `author` is the relation method: no N+1 by accident
  post.author.email
}

async function serialization(): Promise<void> {
  const user = await User.findOrFail(1)
  const json = user.toJSON()
  expectTypeOf(json).toEqualTypeOf<JsonOf<User>>()
  expectTypeOf(json).not.toHaveProperty('password')
  // Hidden by the migration (secret name, .secret(), .hidden()): gone from the type too.
  expectTypeOf(json).not.toHaveProperty('api_token')
  expectTypeOf(json).not.toHaveProperty('backup_phrase')
  expectTypeOf(json).not.toHaveProperty('internal_note')
  expectTypeOf(json).toHaveProperty('email')
  expectTypeOf(json.created_at).toEqualTypeOf<string | null>()
  expectTypeOf(json).not.toHaveProperty('posts')
  const post = await Post.query().with('author').firstOrFail()
  const postJson = post.toJSON()
  expectTypeOf(postJson.author).toEqualTypeOf<JsonOf<User> | null>()
  expectTypeOf(postJson).not.toHaveProperty('isPublished')
  // @ts-expect-error: hidden in the type as well as at runtime
  postJson.author?.password
}

/** Named connections (CONSISTENCY #132): the bound class keeps the model's own type. */
async function namedConnections(): Promise<void> {
  const Archived = Post.on('archive')
  expectTypeOf(Archived).toEqualTypeOf<typeof Post>()
  expectTypeOf(await Post.on('archive').where('status', 'published').get()).toEqualTypeOf<Post[]>()
  expectTypeOf(Post.connection()).toEqualTypeOf<Connection>()
  expectTypeOf(db.connection('reports')).toEqualTypeOf<Connection>()
  expectTypeOf(db.connection()).toEqualTypeOf<Connection>()
  class OnReports extends Model('tags', { fillable: ['name'], connection: 'reports' }) {}
  expectTypeOf(await OnReports.create({ name: 'x' })).toEqualTypeOf<OnReports>()
  // @ts-expect-error: a connection is named by a string
  Post.on(1)
  // @ts-expect-error: a connection is named by a string
  db.connection(42)
  // @ts-expect-error: the connection option is a name, not a Connection object
  Model('tags', { connection: { driver: 'pgsql' } })
  // @ts-expect-error: the bound class still checks columns
  Post.on('archive').where('titel', 'x')
}

/** RFC-0009: the relation introspection and the include cap are typed, and misuse fails. */
async function relationIntrospection(): Promise<void> {
  expectTypeOf(Post.relationNames()).toEqualTypeOf<readonly string[]>()
  // @ts-expect-error: the list is read-only; the allow-list is never edited through it
  Post.relationNames().push('sendInvoice')
  const post = await Post.findOrFail(1)
  const shape = post.tags().describe()
  expectTypeOf(shape).toEqualTypeOf<RelationShape>()
  expectTypeOf(shape.kind).toEqualTypeOf<RelationKind>()
  expectTypeOf<RelationKind>().toEqualTypeOf<'belongsTo' | 'hasMany' | 'belongsToMany'>()
  expectTypeOf(shape.pivot).toEqualTypeOf<
    { readonly table: string; readonly relatedKey: string } | undefined
  >()
  // @ts-expect-error: hasOne is not an includable kind yet (RFC-0009 §7)
  const hasOne: RelationKind = 'hasOne'
  configureOrm({ maxIncludedPerParent: 50 })
  // @ts-expect-error: the per-parent cap is a number
  configureOrm({ maxIncludedPerParent: '50' })
  const shown = await Post.present(post, new URLSearchParams('include=tags'))
  expectTypeOf(shown).toEqualTypeOf<ResourcePresentation>()
  expectTypeOf(shown.truncated).toEqualTypeOf<readonly string[]>()
  void hasOne
}

async function scalarAggregates(): Promise<void> {
  // RFC-0014 §1: exact sums are text, min/max keep the column's row type.
  expectTypeOf(await Project.query().sum('budget')).toEqualTypeOf<string | null>()
  expectTypeOf(await Project.query().avg('budget')).toEqualTypeOf<string | null>()
  // With generated kinds (RFC-0014 §1.2) an integer sum is exact text; without them (orders) a
  // number column could be a double, so the result stays string | number | null.
  expectTypeOf(await Post.query().sum('view_count')).toEqualTypeOf<string | null>()
  expectTypeOf(await Order.query().sum('quantity')).toEqualTypeOf<string | number | null>()
  expectTypeOf(await Order.query().sum('total')).toEqualTypeOf<string | null>()
  expectTypeOf(await Post.query().min('created_at')).toEqualTypeOf<Date | null>()
  expectTypeOf(await Post.query().max('view_count')).toEqualTypeOf<number | null>()
  expectTypeOf(await Post.query().count('category_id')).toEqualTypeOf<number>()
  // @ts-expect-error: no column "view_cuont" (typo)
  await Post.query().sum('view_cuont')
  // @ts-expect-error: a timestamp can't be summed
  await Post.query().sum('created_at')
  // @ts-expect-error: a boolean has no min (PostgreSQL has no min(boolean))
  await User.query().min('is_admin')
  // @ts-expect-error: JSON can't be averaged
  await Post.query().avg('meta')
  // @ts-expect-error: count(column) takes a real column
  await Post.query().count('nowhere')
  // @ts-expect-error: a string column can't be summed (known from the generated kinds)
  await Post.query().sum('title')
  // @ts-expect-error: nor averaged
  await Project.query().avg('name')
  // @ts-expect-error: text order differs by engine and collation: no min/max on a string
  await Post.query().max('title')
  // Without generated kinds, text vs decimal is only known at run time (this compiles).
  void Order.query().sum('number')
}

async function groupedAggregates(): Promise<void> {
  // RFC-0014 §1: specs are checked against the table; rows are typed from the columns.
  const rows = await Post.query().aggregate({
    by: { day: bucket('created_at', 'day', { timeZone: 'UTC' }), status: 'status' },
    values: { views: sum('view_count'), posts: count(), first: min('created_at') },
    orderBy: [['views', 'desc']],
    limit: 10,
  })
  const [row] = rows
  expectTypeOf(row?.day).toEqualTypeOf<Date | null | undefined>()
  expectTypeOf(row?.status).toEqualTypeOf<'draft' | 'published' | undefined>()
  expectTypeOf(row?.views).toEqualTypeOf<string | null | undefined>()
  expectTypeOf(row?.posts).toEqualTypeOf<number | undefined>()
  expectTypeOf(row?.first).toEqualTypeOf<Date | null | undefined>()

  const [kpi] = await Project.query().aggregate({
    values: { total: sum('budget'), mean: avg('budget') },
  })
  expectTypeOf(kpi?.total).toEqualTypeOf<string | null | undefined>()
  const weeks = await Post.query().aggregate({
    by: { week: bucket('published_on', 'week') },
    values: { n: count() },
  })
  expectTypeOf(weeks[0]?.week).toEqualTypeOf<string | null | undefined>()
  // @ts-expect-error: no column "amont" (typo)
  await Post.query().aggregate({ values: { total: sum('amont') } })
  // @ts-expect-error: a timestamp can't be summed
  await Post.query().aggregate({ values: { total: sum('created_at') } })
  await Post.query().aggregate({
    // @ts-expect-error: a date column has no hour bucket
    by: { h: bucket('published_on', 'hour') },
    values: { n: count() },
  })
  // @ts-expect-error: a number column can't be bucketed
  await Post.query().aggregate({ by: { h: bucket('view_count', 'day') }, values: { n: count() } })
  // @ts-expect-error: only UTC buckets for now
  bucket('created_at', 'day', { timeZone: 'Europe/Berlin' })
  await Post.query().aggregate({
    by: { status: 'status' },
    values: { n: count() },
    // @ts-expect-error: "nope" is not a by or values key
    orderBy: [['nope', 'asc']],
  })
  // @ts-expect-error: values is required
  await Post.query().aggregate({ by: { status: 'status' } })
  // @ts-expect-error: a string column is no sum (generated kinds)
  await Post.query().aggregate({ values: { total: sum('title') } })
  // @ts-expect-error: an enum column can't be bucketed
  await Post.query().aggregate({ by: { d: bucket('status', 'day') }, values: { n: count() } })
  // @ts-expect-error: a text column is no group key
  await Post.query().aggregate({ by: { b: 'body' }, values: { n: count() } })
  // @ts-expect-error: a raw timestamp is no group key (use bucket())
  await Post.query().aggregate({ by: { t: 'created_at' }, values: { n: count() } })
  // @ts-expect-error: a JSON column is no group key either
  await Post.query().aggregate({ by: { m: 'meta' }, values: { n: count() } })
  await Post.query().aggregate({
    by: { status: 'status' },
    values: { n: count() },
    // @ts-expect-error: an alias from another spec is unknown here
    orderBy: [['views', 'desc']],
  })
}

async function plainRows(): Promise<void> {
  // RFC-0014 §1: selectRows() returns read-only rows of exactly the asked columns.
  const rows = await Post.query().selectRows('id', 'title', 'created_at').latest().limit(5).get()
  expectTypeOf(rows).toEqualTypeOf<
    Readonly<{ id: number; title: string; created_at: Date | null }>[]
  >()
  const first = await Post.query().selectRows('status').first()
  expectTypeOf(first).toEqualTypeOf<Readonly<{ status: 'draft' | 'published' }> | undefined>()
  // @ts-expect-error: no column "titel" (typo)
  Post.query().selectRows('titel')
  // @ts-expect-error: plain rows are read-only
  if (rows[0] !== undefined) rows[0].title = 'changed'
}

async function safeWrites(): Promise<void> {
  // RFC-0042 W1: update() takes the table's columns with their types and returns matched rows.
  const matched = await Post.query().where('status', 'draft').update({ status: 'published' })
  expectTypeOf(matched).toEqualTypeOf<number>()
  await Post.query()
    .where('id', 1)
    .update({ meta: { tags: ['a'] }, body: null })
  // @ts-expect-error: no column "titel" (typo)
  await Post.query().where('id', 1).update({ titel: 'x' })
  // @ts-expect-error: "archived" is not one of the enum values
  await Post.query().where('id', 1).update({ status: 'archived' })
  // @ts-expect-error: view_count is a number
  await Post.query().where('id', 1).update({ view_count: 'many' })
  // lockForUpdate() keeps the builder (and its result type).
  const locked = Post.query().where('id', 1).lockForUpdate()
  expectTypeOf(locked).toEqualTypeOf(Post.query())
  expectTypeOf(await locked.first()).toEqualTypeOf<Post | undefined>()
}

describe('types', () => {
  test('the checks in this file compiled (tsc runs before vitest in npm test)', () => {
    expectTypeOf(columnsAndValues).toBeFunction()
    expectTypeOf(massAssignment).toBeFunction()
    expectTypeOf(pivotKeys).toBeFunction()
    expectTypeOf(resultsAndCasts).toBeFunction()
    expectTypeOf(relations).toBeFunction()
    expectTypeOf(serialization).toBeFunction()
    expectTypeOf(namedConnections).toBeFunction()
    expectTypeOf(relationIntrospection).toBeFunction()
    expectTypeOf(scalarAggregates).toBeFunction()
    expectTypeOf(groupedAggregates).toBeFunction()
    expectTypeOf(plainRows).toBeFunction()
    expectTypeOf(safeWrites).toBeFunction()
  })
})
