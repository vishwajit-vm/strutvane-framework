/**
 * Valid screen registrations for the RFC-0016 tests: an inspector-like `table-timeline` and a
 * dashboards-like `widget-grid`. Tests change one member at a time.
 */
import type { ScreenRegistration, ScreenText } from '../../src/contracts/index.ts'

/** A label: a catalog key with an optional fallback. */
export const t = (key: string, fallback?: string): ScreenText =>
  fallback === undefined ? { key } : { key, fallback }

/** A complete, valid inspector-like registration; tests change one member at a time. */
export function timeline(overrides: Record<string, unknown> = {}): ScreenRegistration {
  return {
    audience: 'platform',
    visible: () => true,
    screen: {
      id: 'inspector',
      type: 'table-timeline',
      typeVersion: 1,
      path: '/inspector',
      title: t('inspector.title', 'Inspector'),
      description: t('inspector.description', 'Requests and queries.'),
      nav: { group: t('inspector.group', 'Developer'), icon: 'activity', order: 10 },
      list: {
        endpoint: '/_strutvane/inspector/api/entries',
        cursorParam: 'cursor',
        limitParam: 'limit',
        pageSize: { default: 50, max: 100 },
        order: 'newest-first',
      },
      rowKey: 'id',
      timeField: 'createdAt',
      columns: [
        { key: 'createdAt', label: t('inspector.time', 'Time'), format: 'datetime' },
        { key: 'summary', label: t('inspector.summary', 'Summary'), format: 'text' },
      ],
      filters: [
        {
          kind: 'enum',
          param: 'type',
          label: t('inspector.type', 'Type'),
          options: [
            { value: 'query', label: t('inspector.type.query', 'Query') },
            { value: 'request', label: t('inspector.type.request', 'Request') },
          ],
        },
        {
          kind: 'text',
          param: 'request_id',
          label: t('inspector.rid', 'Request id'),
          maxLength: 64,
        },
      ],
      tabs: [
        { id: 'all', label: t('inspector.all', 'All'), filters: {} },
        { id: 'queries', label: t('inspector.queries', 'Queries'), filters: { type: 'query' } },
      ],
      timeRange: { fromParam: 'from', toParam: 'to', presets: ['1h', '24h', '7d'] },
      detail: {
        endpoint: '/_strutvane/inspector/api/entries/{id}',
        fields: [
          {
            key: 'content.sql',
            label: t('inspector.sql', 'SQL'),
            format: 'code',
            showIf: { key: 'type', equals: 'query' },
          },
        ],
      },
      links: [
        {
          label: t('inspector.same', 'Same request'),
          from: 'row',
          screen: 'inspector',
          filters: { request_id: '{requestId}' },
          when: 'requestId',
        },
      ],
      refresh: { seconds: 10 },
      ...overrides,
    } as ScreenRegistration['screen'],
  }
}

/** A valid dashboards-like registration. */
export function grid(name = 'sales', overrides: Record<string, unknown> = {}): ScreenRegistration {
  return {
    audience: 'any',
    permission: `dashboards.${name}` as const,
    screen: {
      id: `dashboards.${name}`,
      type: 'widget-grid',
      typeVersion: 1,
      path: `/dashboards/${name}`,
      title: t(`dashboards.${name}.title`, name),
      nav: { group: t('dashboards.group', 'Dashboards'), icon: 'layout-dashboard', order: 100 },
      layout: { endpoint: `/api/_dashboards/${name}` },
      refresh: { seconds: 60 },
      ...overrides,
    } as ScreenRegistration['screen'],
  }
}
