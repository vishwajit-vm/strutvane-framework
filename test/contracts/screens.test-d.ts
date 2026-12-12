// Type-level tests for the RFC-0016 screen contracts: the served entries (plain strings) and the
// registrations (catalog keys), and the misuse that must not compile.
import { describe, expectTypeOf, test } from 'vitest'
import type {
  NavigationLink,
  ResourceManifest,
  ScreenDescriptor,
  ScreenFilter,
  ScreenLink,
  ScreenRegistrar,
  ScreenRegistration,
  ScreenRegistry,
  ScreenText,
  ScreenVisibilityContext,
  TableTimelineScreen,
  WidgetGridScreen,
} from '../../src/contracts/index.ts'
import { SCREENS_VERSION } from '../../src/contracts/index.ts'
import type { Token } from '../../src/core/container.ts'
import { ScreenRegistryToken } from '../../src/core/index.ts'

const label: ScreenText = { key: 'dashboards.sales.title' }

const served: WidgetGridScreen = {
  id: 'dashboards.sales',
  type: 'widget-grid',
  typeVersion: 1,
  path: '/dashboards/sales',
  title: 'Sales',
  layout: { endpoint: '/api/_dashboards/sales' },
}

const own: WidgetGridScreen<ScreenText> = {
  id: 'dashboards.sales',
  type: 'widget-grid',
  typeVersion: 1,
  path: '/dashboards/sales',
  title: label,
  layout: { endpoint: '/api/_dashboards/sales' },
}

describe('served screens (the manifest)', () => {
  test('labels are plain strings and the version is the literal 1', () => {
    expectTypeOf(served.title).toEqualTypeOf<string>()
    expectTypeOf(SCREENS_VERSION).toEqualTypeOf<1>()
    expectTypeOf<ResourceManifest['screensVersion']>().toEqualTypeOf<1 | undefined>()
    expectTypeOf<ResourceManifest['screens']>().toEqualTypeOf<
      readonly ScreenDescriptor[] | undefined
    >()
    expectTypeOf<ResourceManifest['navigation']>().toEqualTypeOf<
      readonly NavigationLink[] | undefined
    >()
  })

  test('a known type pins its type version and its required members', () => {
    // @ts-expect-error widget-grid version 1 is the only one this contract describes
    const newer: WidgetGridScreen = { ...served, typeVersion: 2 }
    // @ts-expect-error a widget grid needs its layout endpoint
    const noLayout: WidgetGridScreen = {
      id: 'a',
      type: 'widget-grid',
      typeVersion: 1,
      path: '/a',
      title: 'A',
    }
    // @ts-expect-error a timeline needs list, rowKey, timeField, columns and filters
    const bare: TableTimelineScreen = {
      id: 'a',
      type: 'table-timeline',
      typeVersion: 1,
      path: '/a',
      title: 'A',
    }
    void [newer, noLayout, bare]
  })

  test('filters are a closed union: enum needs options, text needs maxLength', () => {
    // @ts-expect-error an enum filter without options
    const enumWithout: ScreenFilter = { kind: 'enum', param: 'type', label: 'Type' }
    // @ts-expect-error a text filter without maxLength
    const textWithout: ScreenFilter = { kind: 'text', param: 'q', label: 'Search' }
    // @ts-expect-error there is no date filter kind
    const date: ScreenFilter = { kind: 'date', param: 'd', label: 'D', maxLength: 1 }
    void [enumWithout, textWithout, date]
  })

  test('a link is a screen id plus filters, never a URL member, and only from row or detail', () => {
    const withHref: ScreenLink = {
      label: 'x',
      from: 'row',
      screen: 'inspector',
      filters: {},
      // @ts-expect-error links have no href
      href: 'https://x',
    }
    // @ts-expect-error from is row or detail
    const fromPage: ScreenLink = { label: 'x', from: 'page', screen: 'inspector', filters: {} }
    void [withHref, fromPage]
  })

  test('an unknown type still needs the common shape', () => {
    const custom: ScreenDescriptor = {
      id: 'kanban',
      type: 'kanban',
      typeVersion: 1,
      path: '/k',
      title: 'K',
      columns: [],
    }
    void custom
    // @ts-expect-error the common members are required for every type
    const noPath: ScreenDescriptor = { id: 'kanban', type: 'kanban', typeVersion: 1, title: 'K' }
    void noPath
  })
})

describe('registrations (catalog keys, deny by default)', () => {
  test('labels in a registration are catalog keys, not plain text (§8 answer 7)', () => {
    const ok: ScreenRegistration = {
      audience: 'any',
      permission: 'dashboards.sales',
      screen: own,
    }
    void ok
    const plain: ScreenRegistration = {
      audience: 'any',
      permission: 'dashboards.sales',
      // @ts-expect-error a plain-text title is refused: labels are resolved per request
      screen: { ...own, title: 'Sales' },
    }
    void plain
    const column: TableTimelineScreen<ScreenText>['columns'][number] = {
      key: 'summary',
      // @ts-expect-error a column label is a catalog key too
      label: 'Summary',
      format: 'text',
    }
    void column
  })

  test('audience is required and closed; a permission is "<resource>.<action>"', () => {
    // @ts-expect-error audience is required
    const noAudience: ScreenRegistration = {
      permission: 'a.b',
      screen: own,
    }
    const badAudience: ScreenRegistration = {
      // @ts-expect-error there is no "everyone" audience
      audience: 'everyone',
      permission: 'a.b',
      screen: own,
    }
    const badPermission: ScreenRegistration = {
      audience: 'any',
      // @ts-expect-error a permission has a dot
      permission: 'view',
      screen: own,
    }
    void [noAudience, badAudience, badPermission]
  })

  test('visible receives the request context and answers a boolean (or a promise of one)', () => {
    expectTypeOf<ScreenRegistration['visible']>().toEqualTypeOf<
      ((context: ScreenVisibilityContext) => boolean | Promise<boolean>) | undefined
    >()
    const wrong: ScreenRegistration = {
      audience: 'platform',
      // @ts-expect-error visible must answer a boolean, not a string
      visible: () => 'yes',
      screen: own,
    }
    void wrong
  })

  test('the registry is scoped per package and bound to a core token', () => {
    expectTypeOf(ScreenRegistryToken).toEqualTypeOf<Token<ScreenRegistry>>()
    expectTypeOf<ScreenRegistry['for']>().returns.toEqualTypeOf<ScreenRegistrar>()
    expectTypeOf<ScreenRegistrar['add']>().parameter(0).toEqualTypeOf<ScreenRegistration>()
    // @ts-expect-error there is no unscoped add(): every screen belongs to a package (§8 answer 1)
    const unscoped = (registry: ScreenRegistry) => registry.add
    void unscoped
  })
})
