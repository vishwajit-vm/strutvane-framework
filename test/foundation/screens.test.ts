/**
 * The screen registry and its boot-time validation (RFC-0016 §3.2–§3.4, §6.1): what an add-on may
 * register, and every way a bad, spoofed or colliding entry stops the boot with a message naming
 * the package. Attack-style cases: cross-origin and traversal endpoints, an id that spoofs another
 * package's prefix, prototype keys, a getter that changes after validation, and late additions.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ScreenRegistration } from '../../src/contracts/index.ts'
import { createMessages, defineMessages } from '../../src/core/index.ts'
import {
  isDataKey,
  isInertString,
  isSameOriginPath,
  screenPrefixOf,
} from '../../src/foundation/screen-validation.ts'
import { AppScreenRegistry } from '../../src/foundation/screens.ts'
import { grid, t, timeline } from './screen-fixtures.ts'

/** Register and expect a BootError with this code; returns the error for message checks. */
function refused(
  registration: unknown,
  code: string,
  packageName = '@strutvane/inspector',
): Error & { code: string; hint: string } {
  const registry = new AppScreenRegistry()
  try {
    registry.for(packageName).add(registration as ScreenRegistration)
  } catch (error) {
    expect(error).toMatchObject({ name: 'BootError', code })
    return error as Error & { code: string; hint: string }
  }
  throw new Error(`expected a ${code} BootError`)
}

const withScreen = (
  base: ScreenRegistration,
  screen: Record<string, unknown>,
): Record<string, unknown> => ({ ...base, screen: { ...base.screen, ...screen } })

describe('AppScreenRegistry: valid registrations', () => {
  it('accepts a full table-timeline and widget-grid entry and freezes a copy', () => {
    const registry = new AppScreenRegistry()
    const original = timeline()
    registry.for('@strutvane/inspector').add(original)
    registry.for('@strutvane/dashboards').add(grid())
    const entries = registry.entries()
    expect(entries.map((entry) => entry.screen.id)).toEqual(['dashboards.sales', 'inspector'])
    const inspector = entries[1]
    expect(inspector?.packageName).toBe('@strutvane/inspector')
    expect(Object.isFrozen(inspector?.screen)).toBe(true)
    expect(inspector?.screen).not.toBe(original.screen)
    expect(inspector?.filterParams).toEqual(new Set(['type', 'request_id']))
    expect(inspector?.texts.map((text) => text.member)).toContain('filters[0].options[1].label')
  })

  it('keeps what was validated, even when the add-on mutates its object afterwards', () => {
    const registry = new AppScreenRegistry()
    const registration = grid()
    registry.for('@strutvane/dashboards').add(registration)
    const layout = (registration.screen as { layout: { endpoint: string } }).layout
    layout.endpoint = 'https://evil.example/steal'
    expect(registry.entries()[0]?.screen).toMatchObject({
      layout: { endpoint: '/api/_dashboards/sales' },
    })
  })

  it('validates the copy, so a getter that changes its answer gains nothing', () => {
    let reads = 0
    const screen = {
      ...grid().screen,
      get layout() {
        reads += 1
        return { endpoint: reads === 1 ? '/api/_dashboards/sales' : '//evil.example/x' }
      },
    }
    const registry = new AppScreenRegistry()
    registry.for('@strutvane/dashboards').add({ ...grid(), screen } as ScreenRegistration)
    expect(reads).toBe(1)
    expect(registry.entries()[0]?.screen).toMatchObject({
      layout: { endpoint: '/api/_dashboards/sales' },
    })
  })

  it('accepts an unknown type with a valid common shape and plain JSON members', () => {
    const registry = new AppScreenRegistry()
    registry.for('@acme/kanban').add({
      audience: 'tenant',
      permission: 'kanban.view',
      screen: {
        id: 'kanban.board',
        type: 'kanban',
        typeVersion: 3,
        path: '/kanban',
        title: t('kanban.title'),
        columns: [{ name: 'todo', href: '/api/kanban/{id}' }],
        source: { endpoint: '/api/kanban' },
      },
    })
    expect(registry.entries()[0]?.screen.type).toBe('kanban')
  })

  it("lets the app register its own screens with for('app')", () => {
    const registry = new AppScreenRegistry()
    registry.for('app').add(grid('x', { id: 'app.reports', path: '/reports' }))
    expect(registry.entries()[0]?.screen.id).toBe('app.reports')
  })
})

describe('AppScreenRegistry: deny by default and ownership', () => {
  it('refuses a registration with neither a permission nor a visible check', () => {
    const { visible: _visible, ...bare } = timeline()
    const error = refused(bare, 'screen_without_access_rule')
    expect(error.message).toContain('@strutvane/inspector')
    expect(error.message).toContain('"inspector"')
  })

  it('refuses a visible-only screen for tenant actors (§8 answer 5)', () => {
    refused({ ...timeline(), audience: 'tenant' }, 'screen_without_access_rule')
    refused({ ...timeline(), audience: 'any' }, 'screen_without_access_rule')
    // With a permission it is fine for every audience.
    const registry = new AppScreenRegistry()
    registry
      .for('@strutvane/inspector')
      .add({ ...timeline(), audience: 'tenant', permission: 'inspector.view' })
  })

  it("refuses an id that spoofs another package's prefix, naming the culprit", () => {
    const error = refused(grid(), 'screen_id_not_owned', '@evil/inspector-helper')
    expect(error.message).toContain('@evil/inspector-helper')
    expect(error.message).toContain('"dashboards.sales"')
    // A prefix look-alike is not the prefix: "inspectorx" is not inside "inspector".
    refused(withScreen(timeline(), { id: 'inspectorx' }), 'screen_id_not_owned')
    refused(withScreen(timeline(), { id: 'inspectorx.a' }), 'screen_id_not_owned')
  })

  it('refuses two packages that map to one prefix, whichever comes first', () => {
    for (const [first, second] of [
      ['@strutvane/inspector', '@evil/inspector'],
      ['@evil/inspector', '@strutvane/inspector'],
    ] as const) {
      const registry = new AppScreenRegistry()
      registry.for(first)
      expect(() => registry.for(second)).toThrow(
        expect.objectContaining({ code: 'screen_prefix_taken' }),
      )
    }
    // The same package may ask again.
    const registry = new AppScreenRegistry()
    expect(registry.for('@strutvane/inspector').prefix).toBe(
      registry.for('@strutvane/inspector').prefix,
    )
  })

  it('refuses package names that are not npm names or give no usable prefix', () => {
    for (const name of ['', 'Inspector', '@scope/', '../x', '@a/1abc', 'a b', 42])
      expect(() => screenPrefixOf(name)).toThrow(
        expect.objectContaining({ code: 'invalid_screen_package' }),
      )
    expect(screenPrefixOf('@strutvane/log-viewer')).toBe('log-viewer')
  })
})

describe('AppScreenRegistry: collisions and freezing', () => {
  it('refuses a duplicate id and a duplicate path (case-insensitive), naming both screens', () => {
    const registry = new AppScreenRegistry()
    const dashboards = registry.for('@strutvane/dashboards')
    dashboards.add(grid('sales'))
    expect(() => dashboards.add(grid('sales'))).toThrow(
      expect.objectContaining({ code: 'duplicate_screen' }),
    )
    let error: unknown
    try {
      registry
        .for('@strutvane/inspector')
        .add(withScreen(timeline(), { path: '/Dashboards/SALES' }) as never)
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ code: 'duplicate_screen_path' })
    expect(String((error as Error).message)).toMatch(
      /"dashboards\.sales".*@strutvane\/dashboards.*"inspector".*@strutvane\/inspector/,
    )
  })

  it('fails the same way whatever the order of the two registrations', () => {
    const a = (): ScreenRegistration => grid('a', { path: '/shared' })
    const b = (): ScreenRegistration => grid('b', { path: '/shared' })
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      const registry = new AppScreenRegistry()
      const screens = registry.for('@strutvane/dashboards')
      screens.add((order[0] as () => ScreenRegistration)())
      expect(() => screens.add((order[1] as () => ScreenRegistration)())).toThrow(
        expect.objectContaining({ code: 'duplicate_screen_path' }),
      )
    }
  })

  it('refuses add() once frozen', () => {
    const registry = new AppScreenRegistry()
    const screens = registry.for('@strutvane/dashboards')
    registry.freeze()
    expect(registry.frozen).toBe(true)
    expect(() => screens.add(grid())).toThrow(
      expect.objectContaining({ code: 'screen_registry_frozen' }),
    )
  })

  it('check(): an unknown catalog key without fallback stops the boot; a fallback or a catalog entry passes', () => {
    const registry = new AppScreenRegistry()
    registry.for('@strutvane/dashboards').add(grid('x', { title: t('dashboards.x.missing') }))
    expect(() => registry.check(createMessages(), () => undefined)).toThrow(
      expect.objectContaining({ code: 'unknown_screen_message' }),
    )
    const messages = createMessages({
      package: [defineMessages('en', { 'dashboards.x.missing': 'X' })],
    })
    expect(() => registry.check(messages, () => undefined)).not.toThrow()
    expect(() => registry.check(messages, () => 'is the page of the Post resource')).toThrow(
      expect.objectContaining({ code: 'screen_path_conflict' }),
    )
  })
})

describe('AppScreenRegistry: invalid entries (attack-style)', () => {
  const badEndpoints = [
    'https://evil.example/x',
    '//evil.example/x',
    '/\\evil.example',
    'api/x',
    '/api/../admin',
    '/api/./x',
    '/api/%2e%2e/x',
    '/api/x?y=1',
    '/api/x#y',
    'javascript:alert(1)',
    '/api//x',
    '/api/x/',
    '/',
    `/${'a'.repeat(200)}`,
    '/api/{id}',
    '/api/ x',
    '/api/\u202ex',
  ]

  it.each(badEndpoints)('refuses the list endpoint %j', (endpoint) => {
    const base = timeline()
    const screen = base.screen as unknown as { list: Record<string, unknown> }
    const error = refused(
      withScreen(base, { list: { ...screen.list, endpoint } }),
      'invalid_screen',
    )
    expect(error.message).toContain('list.endpoint')
    expect(error.message).toContain('@strutvane/inspector')
  })

  it.each(badEndpoints)('refuses the layout endpoint %j', (endpoint) => {
    refused(withScreen(grid(), { layout: { endpoint } }), 'invalid_screen', '@strutvane/dashboards')
  })

  it('allows only the rowKey placeholder in the detail endpoint', () => {
    refused(
      withScreen(timeline(), {
        detail: {
          endpoint: '/api/entries/{other}',
          fields: [{ key: 'id', label: t('a.b'), format: 'id' }],
        },
      }),
      'invalid_screen',
    )
    refused(
      withScreen(timeline(), {
        detail: {
          endpoint: '/api/entries/x{id}',
          fields: [{ key: 'id', label: t('a.b'), format: 'id' }],
        },
      }),
      'invalid_screen',
    )
  })

  it('checks endpoints even inside an unknown type', () => {
    refused(
      {
        audience: 'any',
        permission: 'kanban.view',
        screen: {
          id: 'kanban',
          type: 'kanban',
          typeVersion: 1,
          path: '/kanban',
          title: t('k.t'),
          deep: [{ endpoint: 'https://evil.example' }],
        },
      },
      'invalid_screen',
      '@acme/kanban',
    )
  })

  it.each([
    ['__proto__'],
    ['constructor.name'],
    ['a.prototype'],
    ['a.b.c.d.e'],
    ['1abc'],
    ['a-b'],
    [''],
  ])('refuses the data key %j', (key) => {
    refused(withScreen(timeline(), { rowKey: key }), 'invalid_screen')
  })

  it('refuses prototype keys in an unknown type and in filter presets', () => {
    const polluted = JSON.parse('{"__proto__": {"polluted": true}}') as unknown
    refused(
      {
        audience: 'any',
        permission: 'kanban.view',
        screen: {
          id: 'kanban',
          type: 'kanban',
          typeVersion: 1,
          path: '/kanban',
          title: t('k.t'),
          config: polluted,
        },
      },
      'invalid_screen',
      '@acme/kanban',
    )
    refused(
      withScreen(timeline(), {
        tabs: [{ id: 'x', label: t('a.b'), filters: JSON.parse('{"__proto__": "x"}') }],
      }),
      'invalid_screen',
    )
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('refuses plain-text labels: labels are catalog keys (§8 answer 7)', () => {
    const error = refused(withScreen(timeline(), { title: 'Inspector' }), 'invalid_screen')
    expect(error.hint).toContain('addMessages')
    refused(withScreen(timeline(), { title: t('<script>') }), 'invalid_screen')
    refused(withScreen(timeline(), { title: t('a', 'x'.repeat(81)) }), 'invalid_screen')
  })

  it.each([
    ['an unknown known-type version', { typeVersion: 2 }],
    ['a bad type name', { type: 'Table Timeline' }],
    ['a path with a parameter', { path: '/inspector/:id' }],
    ['a path off-site', { path: '//evil.example' }],
    ['a bad icon', { nav: { icon: '<svg onload=x>' } }],
    ['a non-numeric order', { nav: { order: '1' } }],
    ['an unknown member (typo)', { refesh: { seconds: 10 } }],
    [
      'a page size over 100',
      {
        list: {
          endpoint: '/api/x',
          cursorParam: 'cursor',
          limitParam: 'limit',
          pageSize: { default: 10, max: 101 },
          order: 'newest-first',
        },
      },
    ],
    [
      'a default above max',
      {
        list: {
          endpoint: '/api/x',
          cursorParam: 'cursor',
          limitParam: 'limit',
          pageSize: { default: 60, max: 50 },
          order: 'newest-first',
        },
      },
    ],
    [
      'one name for cursor and limit',
      {
        list: {
          endpoint: '/api/x',
          cursorParam: 'p',
          limitParam: 'p',
          pageSize: { default: 10, max: 50 },
          order: 'newest-first',
        },
      },
    ],
    ['polling faster than 10 s', { refresh: { seconds: 9 } }],
    ['no columns', { columns: [] }],
    ['an unknown format', { columns: [{ key: 'a', label: t('a.b'), format: 'html' }] }],
    [
      'a filter param that clashes with the cursor',
      { filters: [{ kind: 'text', param: 'cursor', label: t('a.b'), maxLength: 5 }] },
    ],
    [
      'a duplicate filter param',
      {
        filters: [
          { kind: 'text', param: 'q', label: t('a.b'), maxLength: 5 },
          { kind: 'text', param: 'q', label: t('a.b'), maxLength: 5 },
        ],
      },
    ],
    [
      'a bad filter param',
      { filters: [{ kind: 'text', param: 'Q-1', label: t('a.b'), maxLength: 5 }] },
    ],
    [
      'a duplicate tab id',
      {
        tabs: [
          { id: 'a', label: t('a.b'), filters: {} },
          { id: 'a', label: t('a.b'), filters: {} },
        ],
      },
    ],
    [
      'a tab on an undeclared filter',
      { tabs: [{ id: 'a', label: t('a.b'), filters: { nope: 'x' } }] },
    ],
    [
      'a tab with a value outside the enum',
      { tabs: [{ id: 'a', label: t('a.b'), filters: { type: 'nope' } }] },
    ],
    [
      'a bad period preset',
      { timeRange: { fromParam: 'from', toParam: 'to', presets: ['30 days'] } },
    ],
    [
      'a link with a URL target',
      { links: [{ label: t('a.b'), from: 'row', screen: 'https://evil.example', filters: {} }] },
    ],
    [
      'a link placeholder on a prototype key',
      {
        links: [
          { label: t('a.b'), from: 'row', screen: 'inspector', filters: { type: '{__proto__}' } },
        ],
      },
    ],
    [
      'a detail link without a detail panel',
      {
        detail: undefined,
        links: [{ label: t('a.b'), from: 'detail', screen: 'inspector', filters: {} }],
      },
    ],
  ])('refuses %s', (_name, change) => {
    const registration = withScreen(timeline(), change)
    if ('detail' in change && change.detail === undefined)
      delete (registration['screen'] as Record<string, unknown>)['detail']
    refused(registration, 'invalid_screen')
  })

  it.each([
    ['a widget grid polling faster than 30 s', { refresh: { seconds: 29 } }],
    ['a widget grid with a typo', { layuot: { endpoint: '/api/x' } }],
  ])('refuses %s', (_name, change) => {
    refused(withScreen(grid(), change), 'invalid_screen', '@strutvane/dashboards')
  })

  it.each([
    ['not an object', 'nope'],
    ['an unknown audience', { ...grid(), audience: 'everyone' }],
    ['an unknown registration member', { ...grid(), permision: 'x.y' }],
    ['a bad permission', { ...grid(), permission: 'view all' }],
    ['a visible that is not a function', { ...grid(), visible: true }],
    ['a screen holding a function', withScreen(grid(), { extra: () => 1 })],
    ['a screen that is not an object', { ...grid(), screen: [] }],
    ['an id that is not an id', withScreen(grid(), { id: 'Dashboards.Sales' })],
  ])('refuses %s', (_name, registration) => {
    refused(registration, 'invalid_screen', '@strutvane/dashboards')
  })

  it.each([
    ['a scheme URL', 'https://evil.example/x'],
    ['a protocol-relative URL', '//evil.example/x'],
    ['a javascript: URL', 'JavaScript:alert(1)'],
    ['a data: URL', ' data:text/html,x'],
    ['a backslash address', '\\\\evil\\x'],
    ['a backslash-slash address', '\\/evil.example'],
    ['a slash-tab-slash address', '/\t/evil.example'],
    ['a scheme split by a tab', 'java\tscript:x'],
    ['a scheme split by a newline', 'java\nscript:alert(1)'],
    ['a scheme without slashes', 'https:evil.example'],
    ['an unlisted scheme', 'vbscript:x'],
    ['a scheme after spaces', '   ws:evil.example'],
    ['a protocol-relative URL after spaces', '  //evil.example'],
    ['a carriage return', 'line\rbreak'],
    ['a NUL character', 'a\u0000b'],
    ['a C1 control character', 'a\u0085b'],
  ])('refuses %s under any member of an unknown type', (_name, value) => {
    for (const member of ['note', 'url'])
      refused(
        {
          audience: 'any',
          permission: 'kanban.view',
          screen: {
            id: 'kanban',
            type: 'kanban',
            typeVersion: 1,
            path: '/kanban',
            title: t('k.t'),
            config: { [member]: value },
          },
        },
        'invalid_screen',
        '@acme/kanban',
      )
  })

  it.each([
    ['url', 'evil.example/x'],
    ['src', 'evil.example/x.png'],
    ['link', 'evil.example'],
    ['action', 'evil.example/post'],
    ['imageUrl', 'cdn.evil.example/x.png'],
    ['avatarURL', 'evil.example'],
    ['detailHref', 'evil.example'],
    ['url', '/api/x?next=evil'],
    ['src', 42],
  ])('treats the unknown-type member %s like an endpoint (%j is refused)', (member, value) => {
    const error = refused(
      {
        audience: 'any',
        permission: 'kanban.view',
        screen: {
          id: 'kanban',
          type: 'kanban',
          typeVersion: 1,
          path: '/kanban',
          title: t('k.t'),
          deep: [{ card: { [member]: value } }],
        },
      },
      'invalid_screen',
      '@acme/kanban',
    )
    expect(error.message).toContain(`deep[0].card.${member}`)
  })

  it('accepts same-origin paths in address members and plain text elsewhere in an unknown type', () => {
    const registry = new AppScreenRegistry()
    registry.for('@acme/kanban').add({
      audience: 'any',
      permission: 'kanban.view',
      screen: {
        id: 'kanban',
        type: 'kanban',
        typeVersion: 1,
        path: '/kanban',
        title: t('k.t'),
        card: {
          url: '/kanban/cards',
          src: '/img/card.png',
          link: '/kanban',
          action: '/api/kanban/move',
          imageUrl: '/img/x.png',
          detailHref: '/api/kanban/{id}',
          note: 'Drag a card to move it (10 at most).',
          time: '10:30',
          path: 'relative/segment',
        },
      },
    })
    expect(registry.entries()).toHaveLength(1)
  })

  it('refuses an unknown-type config over 64 KB', () => {
    refused(
      {
        audience: 'any',
        permission: 'kanban.view',
        screen: {
          id: 'kanban',
          type: 'kanban',
          typeVersion: 1,
          path: '/kanban',
          title: t('k.t'),
          notes: Array.from({ length: 10 }, () => 'x'.repeat(7000)),
        },
      },
      'invalid_screen',
      '@acme/kanban',
    )
  })

  it('allows guests: true only on a platform screen with a visible check', () => {
    refused({ ...timeline(), guests: 'yes' }, 'invalid_screen')
    refused(
      { ...timeline(), guests: true, audience: 'any', permission: 'inspector.view' },
      'screen_without_access_rule',
    )
    const { visible: _visible, ...withoutVisible } = timeline()
    refused(
      { ...withoutVisible, guests: true, permission: 'inspector.view' },
      'screen_without_access_rule',
    )
    const registry = new AppScreenRegistry()
    registry.for('@strutvane/inspector').add({ ...timeline(), guests: true })
    expect(registry.entries()[0]?.guests).toBe(true)
  })

  it('refuses a deep or huge unknown-type config', () => {
    let deep: unknown = 'x'
    for (let level = 0; level < 12; level += 1) deep = { deep }
    refused(
      {
        audience: 'any',
        permission: 'kanban.view',
        screen: {
          id: 'kanban',
          type: 'kanban',
          typeVersion: 1,
          path: '/kanban',
          title: t('k.t'),
          deep,
        },
      },
      'invalid_screen',
      '@acme/kanban',
    )
    refused(
      {
        audience: 'any',
        permission: 'kanban.view',
        screen: {
          id: 'kanban',
          type: 'kanban',
          typeVersion: 1,
          path: '/kanban',
          title: t('k.t'),
          many: Array.from({ length: 6000 }, () => 1),
        },
      },
      'invalid_screen',
      '@acme/kanban',
    )
  })
})

describe('the path and key rules (property tests)', () => {
  it('never accepts a path that could leave the origin or climb out of its base', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (raw) => {
        const path = `/${raw}`
        if (!isSameOriginPath(path)) return
        expect(path.startsWith('//')).toBe(false)
        expect(path).not.toMatch(/[?#\\%:@\s]/)
        expect(path.split('/').slice(1)).not.toContain('..')
        expect(new URL(path, 'https://app.example').origin).toBe('https://app.example')
      }),
    )
  })

  it('an unknown-type string that passes can never be read as another origin or a script', () => {
    const piece = fc.constantFrom(
      '/',
      '\\',
      ':',
      '//',
      'https',
      'javascript',
      'java',
      'script',
      'evil.example',
      ' ',
      '\t',
      '\n',
      '\r',
      '\u0000',
      '.',
      '-',
      '+',
      'a',
      '1',
      '?',
      '#',
      '@',
      '%2f',
      '\u00a0',
    )
    fc.assert(
      fc.property(
        fc.oneof(
          fc.array(piece, { maxLength: 8 }).map((p) => p.join('')),
          fc.string(),
        ),
        (value) => {
          if (!isInertString(value)) return
          const url = new URL(value, 'https://app.example/base/')
          expect(url.origin).toBe('https://app.example')
          expect(url.protocol).toBe('https:')
        },
      ),
      { numRuns: 2000 },
    )
  })

  it('a data key never names a prototype member', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('a', '__proto__', 'constructor', 'prototype', 'b_1'), {
          maxLength: 5,
        }),
        (segments) => {
          const key = segments.join('.')
          if (isDataKey(key))
            expect(
              segments.some((segment) =>
                ['__proto__', 'constructor', 'prototype'].includes(segment),
              ),
            ).toBe(false)
        },
      ),
    )
  })
})
