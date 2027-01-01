/**
 * `resourceTypeOf`: the one permission resource name every layer and add-on uses for a table.
 * The catalog, the role-map policy and the CRUD controller's hook payload all read this function,
 * so the agreement test below guards against a second derivation creeping back in.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as core from '../../src/core/index.ts'
import { resourceTypeOf } from '../../src/core/resource-type.ts'
import { resourceTypeOf as catalogResourceTypeOf } from '../../src/http/app/resource-catalog.ts'

describe('resourceTypeOf', () => {
  it.each([
    ['projects', 'project'],
    ['invoice_lines', 'invoiceLine'],
    ['order_items', 'orderItem'],
    ['categories', 'category'],
    ['people', 'person'],
    ['news', 'news'],
    ['invoice_line', 'invoiceLine'],
  ])('%s → %s', (table, expected) => {
    expect(resourceTypeOf(table)).toBe(expected)
  })

  it('is exported from @strutvane/framework/core', () => {
    expect(core.resourceTypeOf).toBe(resourceTypeOf)
  })

  it('is the very function the resource catalog uses, so the two cannot drift', () => {
    expect(catalogResourceTypeOf).toBe(resourceTypeOf)
  })

  it('is what the CRUD controller names a resource with (from the table, not a second rule)', () => {
    const source = readFileSync(
      new URL('../../src/http/app/resource-controller.ts', import.meta.url),
      'utf8',
    )
    expect(source).toContain('type: resourceTypeOf(metadata.table)')
    expect(source).not.toMatch(/lowerCamel\(/)
  })
})
