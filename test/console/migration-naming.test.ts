/**
 * Laravel naming parity: tables ⇄ models ⇄ labels, and migration names ⇄ stubs.
 */
import { describe, expect, test } from 'vitest'
import {
  inferMigrationIntent,
  migrationFileName,
  migrationStub,
} from '../../src/console/make/migration-stubs.ts'
import {
  camelCase,
  humanize,
  modelNameForTable,
  pluralize,
  singularize,
  slugify,
} from '../../src/core/inflection.ts'

describe('inflection', () => {
  test.each([
    ['post', 'posts'],
    ['category', 'categories'],
    ['day', 'days'],
    ['status', 'statuses'],
    ['box', 'boxes'],
    ['person', 'people'],
    ['news', 'news'],
    ['blog_post', 'blog_posts'],
    // Acceptance F-12 (2026-12-01): "-ses" plurals of words ending in "se" lost the "e".
    ['warehouse', 'warehouses'],
    ['database', 'databases'],
    ['house', 'houses'],
    ['course', 'courses'],
    ['purchase', 'purchases'],
    ['license', 'licenses'],
    ['response', 'responses'],
    ['case', 'cases'],
    ['address', 'addresses'],
    ['class', 'classes'],
    ['bus', 'buses'],
    ['match', 'matches'],
    ['wish', 'wishes'],
    ['tax', 'taxes'],
    ['product_warehouse', 'product_warehouses'],
    // framework#193 (hospital stress test): "-sis" nouns gave "Diagnose"; the "-se" words above
    // and below must keep their "e".
    ['diagnosis', 'diagnoses'],
    ['analysis', 'analyses'],
    ['dialysis', 'dialyses'],
    ['paralysis', 'paralyses'],
    ['prognosis', 'prognoses'],
    ['synopsis', 'synopses'],
    ['thesis', 'theses'],
    ['hypothesis', 'hypotheses'],
    ['synthesis', 'syntheses'],
    ['parenthesis', 'parentheses'],
    ['crisis', 'crises'],
    ['emphasis', 'emphases'],
    ['oasis', 'oases'],
    ['lab_analysis', 'lab_analyses'],
    ['patient_diagnosis', 'patient_diagnoses'],
    ['dose', 'doses'],
    ['base', 'bases'],
    ['nurse', 'nurses'],
    ['expense', 'expenses'],
    ['clause', 'clauses'],
    ['campus', 'campuses'],
  ])('%s ⇄ %s', (singular, plural) => {
    expect(pluralize(singular)).toBe(plural)
    expect(singularize(plural)).toBe(singular)
  })

  test('table → model name, camelCase and human labels', () => {
    expect(modelNameForTable('posts')).toBe('Post')
    expect(modelNameForTable('blog_posts')).toBe('BlogPost')
    expect(modelNameForTable('categories')).toBe('Category')
    expect(modelNameForTable('diagnoses')).toBe('Diagnosis')
    expect(modelNameForTable('lab_analyses')).toBe('LabAnalysis')
    expect(camelCase('blog_posts')).toBe('blogPosts')
    expect(humanize('author_id')).toBe('Author')
    expect(humanize('created_at')).toBe('Created at')
  })
})

describe('make:migration', () => {
  test.each([
    ['create_posts_table', { kind: 'create', table: 'posts' }],
    ['create_blog_posts_table', { kind: 'create', table: 'blog_posts' }],
    ['add_subtitle_to_posts_table', { kind: 'alter', table: 'posts' }],
    ['remove_excerpt_from_posts_table', { kind: 'alter', table: 'posts' }],
    ['2026_01_03_000000_add_subtitle_to_posts_table.ts', { kind: 'alter', table: 'posts' }],
    ['rename_labels_to_tags', { kind: 'blank' }],
    ['backfill_slugs', { kind: 'blank' }],
  ])('%s → %o', (name, intent) => {
    expect(inferMigrationIntent(name)).toEqual(intent)
  })

  test('file names sort in run order and use UTC', () => {
    expect(migrationFileName('create_posts_table', new Date('2026-01-02T03:04:05Z'))).toBe(
      '2026_01_02_030405_create_posts_table.ts',
    )
  })

  test("stubs match the intent, like Laravel's create/update/blank stubs", () => {
    expect(migrationStub('create_posts_table')).toContain("schema.create('posts', (t) => {")
    expect(migrationStub('create_posts_table')).toContain("schema.dropIfExists('posts')")
    // No unused parameters in an untouched stub: an app's strict typecheck refuses them (F-23).
    expect(migrationStub('add_subtitle_to_posts_table')).toContain("schema.table('posts', () => {")
    expect(migrationStub('backfill_slugs')).toContain('up() {')
    expect(migrationStub('backfill_slugs')).toContain('down() {')
  })
})

describe('slugify', () => {
  test.each([
    ['Hello, World!', 'hello-world'],
    ['  Crème brûlée  ', 'creme-brulee'],
    ['100% TypeScript', '100-typescript'],
    ['---', ''],
  ])('%s → %s', (text, slug) => {
    expect(slugify(text)).toBe(slug)
  })
})
