/**
 * The building blocks: notification data rules (plain JSON, no secrets, size and depth limits,
 * prototype keys), the class and `defineNotification` forms, notifiables (keys, routes, locales,
 * on-demand), the cursor, `MailNotification` rendering and its link rules, the config and the
 * channel registry.
 */
import { describe, expect, it } from 'vitest'
import { Model } from '../../src/database/orm/model.ts'
import { Attachment } from '../../src/mail/attachment.ts'
import { renderMailable } from '../../src/mail/mailable.ts'
import { NotificationChannelRegistry } from '../../src/notifications/channels.ts'
import { resolveNotificationsConfig } from '../../src/notifications/config.ts'
import { decodeCursor, encodeCursor } from '../../src/notifications/cursor.ts'
import {
  checkNotificationData,
  type NotificationData,
  parseNotificationData,
} from '../../src/notifications/data.ts'
import {
  invalidNotification,
  isNotificationError,
  NotificationError,
} from '../../src/notifications/errors.ts'
import { checkNotificationLinks, isLinkKey } from '../../src/notifications/links.ts'
import { checkActionUrl, MailNotification } from '../../src/notifications/mail-message.ts'
import {
  AnonymousNotifiable,
  checkKey,
  describeNotifiable,
  localeOf,
  notifiable,
  notificationKeyOf,
  routeFor,
} from '../../src/notifications/notifiable.ts'
import {
  channelMessage,
  defineNotification,
  Notification,
  type NotificationContext,
  notificationTypeOf,
} from '../../src/notifications/notification.ts'
import { InvoicePaid, Ping, TestUser, thrown } from './helpers.ts'

const ctx: NotificationContext = {
  id: '00000000-0000-4000-8000-000000000001',
  channel: 'database',
  locale: undefined,
  environment: 'testing',
  t: (key) => key,
}

describe('notification data', () => {
  it('accepts plain JSON and returns its encoding', () => {
    const value = { a: 'x', n: 1.5, ok: true, none: null, list: [1, { b: 'c' }] }
    const { data, json } = checkNotificationData(value, 'data')
    expect(data).toBe(value)
    expect(JSON.parse(json)).toEqual(value)
  })

  it('refuses everything that is not plain JSON, naming the path', () => {
    const cases: readonly [unknown, string][] = [
      [[1], 'data'],
      ['text', 'data'],
      [null, 'data'],
      [{ at: new Date() }, 'data.at'],
      [{ n: Number.NaN }, 'data.n'],
      [{ n: Number.POSITIVE_INFINITY }, 'data.n'],
      [{ n: -0 }, 'data.n'],
      [{ big: 10n }, 'data.big'],
      [{ u: undefined }, 'data.u'],
      [{ f: () => 1 }, 'data.f'],
      [{ s: Symbol('x') }, 'data.s'],
      [{ model: new TestUser('1', 'a@b.test') }, 'data.model'],
      [{ map: new Map() }, 'data.map'],
    ]
    for (const [value, path] of cases) {
      const error = thrown<NotificationError>(() => checkNotificationData(value, 'data'))
      expect(error.code).toBe('notification_invalid')
      expect(error.reason).toBe('data_not_plain')
      expect(error.params['path']).toBe(path)
    }
    const date = thrown<NotificationError>(() => checkNotificationData({ at: new Date() }, 'data'))
    expect(date.hint).toContain('toISOString')
  })

  it('refuses cycles, prototype keys and deep nesting', () => {
    const cycle: Record<string, unknown> = {}
    cycle['self'] = cycle
    expect(thrown<NotificationError>(() => checkNotificationData(cycle, 'data')).hint).toContain(
      'circular',
    )
    const polluted = JSON.parse('{"__proto__": {"admin": true}}') as unknown
    expect(
      thrown<NotificationError>(() => checkNotificationData(polluted, 'data')).params['path'],
    ).toBe('data.__proto__')
    expect(
      thrown<NotificationError>(() => checkNotificationData({ constructor: 1 }, 'data')).hint,
    ).toContain('reserved key')
    let deep: unknown = 'leaf'
    for (let level = 0; level < 12; level++) deep = { level: deep }
    expect(thrown<NotificationError>(() => checkNotificationData(deep, 'data')).hint).toContain(
      'deeper',
    )
    expect(
      thrown<NotificationError>(() =>
        checkNotificationData({ a: { b: 1 } }, 'data', { maxBytes: 100, maxDepth: 0 }),
      ).hint,
    ).toContain('deeper than 0')
  })

  it('refuses secret-looking keys anywhere (the logger list): stored data must never hold secrets', () => {
    for (const key of ['password', 'apiKey', 'resetToken', 'client_secret', 'otp', 'cardNumber']) {
      const error = thrown<NotificationError>(() =>
        checkNotificationData({ nested: [{ [key]: 'x' }] }, 'toDatabase()'),
      )
      expect(error.reason).toBe('data_sensitive')
      expect(error.params['path']).toBe(`toDatabase().nested[0].${key}`)
      expect(error.message).not.toContain('"x"')
    }
    expect(() => checkNotificationData({ invoiceId: 'x', amount: '1' }, 'data')).not.toThrow()
  })

  it('caps the encoded size in bytes (multi-byte text counts in full)', () => {
    const multibyte = thrown<NotificationError>(() =>
      checkNotificationData({ t: 'é'.repeat(60) }, 'data', { maxBytes: 100, maxDepth: 8 }),
    )
    expect(multibyte.hint).toContain('under 100 bytes')
    expect(multibyte.params).toMatchObject({ bytes: 128, max: 100 })
    const error = thrown<NotificationError>(() =>
      checkNotificationData({ t: 'x'.repeat(20_000) }, 'data'),
    )
    expect(error.reason).toBe('data_too_large')
    expect(error.params).toMatchObject({ max: 16_384 })
  })

  it('parses stored text back safely', () => {
    expect(parseNotificationData('{"a":1}')).toEqual({ a: 1 })
    expect(parseNotificationData('not json')).toEqual({})
    expect(parseNotificationData('[1,2]')).toEqual({})
    const parsed = parseNotificationData('{"__proto__":{"admin":true},"ok":1}')
    expect(parsed).toEqual({ ok: 1 })
    expect(({} as { admin?: boolean }).admin).toBeUndefined()
  })
})

describe('notifications as classes', () => {
  it('checks, copies and freezes the data on construction', () => {
    const input = { invoiceId: 'inv_1', amount: '12.00' }
    const notification = new InvoicePaid(input)
    input.invoiceId = 'changed'
    expect(notification.data.invoiceId).toBe('inv_1')
    expect(Object.isFrozen(notification.data)).toBe(true)
    expect(() => new Ping({ n: Number.NaN })).toThrow(NotificationError)
  })

  it('needs a stable lowercase type name', () => {
    class Untyped extends Notification {
      override via(): readonly string[] {
        return []
      }
    }
    class Shouting extends Notification {
      static override readonly type = 'Invoice Paid'
      override via(): readonly string[] {
        return []
      }
    }
    expect(thrown<NotificationError>(() => new Untyped({}).notificationType).reason).toBe(
      'type_missing',
    )
    expect(thrown<NotificationError>(() => new Untyped({}).notificationType).hint).toContain(
      'Untyped',
    )
    expect(thrown<NotificationError>(() => new Shouting({}).notificationType).reason).toBe(
      'invalid_type',
    )
    expect(new InvoicePaid({ invoiceId: 'i', amount: '1' }).notificationType).toBe('invoice-paid')
    expect(thrown<NotificationError>(() => notificationTypeOf({ name: '' })).params).toMatchObject({
      class: 'anonymous',
    })
  })

  it('finds the message method of any channel, including dashed add-on names', async () => {
    class Multi extends Notification {
      static override readonly type = 'multi'
      override via(): readonly string[] {
        return ['web-push']
      }
      toWebPush(): { readonly title: string } {
        return { title: 'Hi' }
      }
    }
    const multi = new Multi({})
    const user = new TestUser('1', 'a@b.test')
    expect(await channelMessage(multi, 'web-push', user, ctx)).toEqual({ title: 'Hi' })
    expect(multi.messageFor('constructor', user, ctx)).toBeUndefined()
    expect(multi.messageFor('Bad Name', user, ctx)).toBeUndefined()
    const missing = await channelMessage(multi, 'slack', user, ctx).catch((error: unknown) => error)
    expect(missing).toMatchObject({ reason: 'message_missing' })
    expect((missing as NotificationError).hint).toContain('toSlack()')
  })

  it('locale() and afterCommit() adjust one instance; the class options are its defaults', () => {
    class Committed extends Ping {
      static override readonly type = 'committed'
      static override readonly afterCommit = true
    }
    const notification = new Committed({ n: 1 })
    expect(notification.deliversAfterCommit).toBe(true)
    expect(notification.afterCommit(false).deliversAfterCommit).toBe(false)
    expect(new Ping({ n: 1 }).deliversAfterCommit).toBeUndefined()
    expect(new Ping({ n: 1 }).afterCommit().deliversAfterCommit).toBe(true)
    expect(notification.locale('pt-BR').chosenLocale).toBe('pt-BR')
    expect(() => notification.locale('en_US; DROP')).toThrow(NotificationError)
  })
})

describe('defineNotification', () => {
  const Defined = defineNotification<{ invoiceId: string }>({
    type: 'invoice-defined',
    via: (_notifiable, data) =>
      data.invoiceId === 'mail-too' ? ['mail', 'database'] : ['database'],
    toMail: (_notifiable, data) => new MailNotification().subject(data.invoiceId),
    toDatabase: (_notifiable, data) => ({ id: data.invoiceId }),
    toBroadcast: (_notifiable, data) => ({ data: { id: data.invoiceId } }),
    messages: { slack: (_notifiable, data) => `paid ${data.invoiceId}` },
    shouldSend: (_notifiable, channel) => channel !== 'mail',
    rateLimit: { max: 2, perSeconds: 60 },
    queue: { queue: 'low' },
    afterCommit: true,
  })

  it('builds a notification class with the definition as its methods', async () => {
    const user = new TestUser('1', 'a@b.test')
    const notification = Defined.with({ invoiceId: 'inv_1' })
    expect(notification).toBeInstanceOf(Defined)
    expect(notification).toBeInstanceOf(Notification)
    expect(Defined.name).toBe('InvoiceDefined')
    expect(Defined.type).toBe('invoice-defined')
    expect(Defined.queue).toEqual({ queue: 'low' })
    expect(Defined.rateLimit).toEqual({ max: 2, perSeconds: 60 })
    expect(notification.deliversAfterCommit).toBe(true)
    expect(await notification.via(user)).toEqual(['database'])
    expect(await new Defined({ invoiceId: 'mail-too' }).via(user)).toEqual(['mail', 'database'])
    expect(await channelMessage(notification, 'database', user, ctx)).toEqual({ id: 'inv_1' })
    expect(await channelMessage(notification, 'broadcast', user, ctx)).toEqual({
      data: { id: 'inv_1' },
    })
    expect(await channelMessage(notification, 'slack', user, ctx)).toBe('paid inv_1')
    expect(await channelMessage(notification, 'mail', user, ctx)).toBeInstanceOf(MailNotification)
    expect(notification.messageFor('teams', user, ctx)).toBeUndefined()
    expect(notification.messageFor('toString', user, ctx)).toBeUndefined()
    expect(await notification.shouldSend?.(user, 'mail')).toBe(false)
    expect(await notification.shouldSend?.(user, 'database')).toBe(true)
  })

  it('defaults: no queue, no limit, shouldSend true; a bad type fails at definition', async () => {
    const Plain = defineNotification({ type: 'plain', via: () => ['database'] })
    const plain = Plain.with({})
    expect(Plain.queue).toBe(false)
    expect(Plain.rateLimit).toBeUndefined()
    expect(await plain.shouldSend?.(new TestUser('1', 'a@b.test'), 'database')).toBe(true)
    expect(plain.messageFor('mail', new TestUser('1', 'a@b.test'), ctx)).toBeUndefined()
    expect(() => defineNotification({ type: 'Not Valid', via: () => [] })).toThrow(
      NotificationError,
    )
  })
})

describe('notifiables', () => {
  // The framework's own tests have no generated TableRegistry: name the table through a cast.
  class Post extends (Model as unknown as (table: string) => new () => object)('posts') {}

  it('keys: notificationKey(), ORM models by table and id, nothing guessed', () => {
    expect(notificationKeyOf(new TestUser('42', 'a@b.test'))).toEqual({ type: 'users', id: '42' })
    const post = new Post()
    Object.assign(post, { id: 7 })
    expect(notificationKeyOf(post)).toEqual({ type: 'posts', id: '7' })
    expect(thrown<NotificationError>(() => notificationKeyOf(new Post())).reason).toBe(
      'notifiable_key_missing',
    )
    // A plain object with an id is not guessed into "users": two kinds would share an inbox.
    expect(
      thrown<NotificationError>(() => notificationKeyOf({ id: 1, email: 'a@b.test' })).reason,
    ).toBe('notifiable_key_missing')
    expect(notificationKeyOf(new AnonymousNotifiable())).toBeUndefined()
    expect(describeNotifiable(undefined)).toBe('on-demand')
    expect(describeNotifiable({ type: 'users', id: '1' })).toBe('users:1')
  })

  it('checks keys strictly', () => {
    expect(checkKey({ type: 'users', id: 42 })).toEqual({ type: 'users', id: '42' })
    expect(checkKey({ type: 'App.Team', id: 9n })).toEqual({ type: 'App.Team', id: '9' })
    for (const bad of [
      null,
      'users:1',
      { type: '', id: '1' },
      { type: 'users', id: '' },
      { type: 'users', id: 'a b' },
      { type: 'users', id: 'x'.repeat(65) },
      { type: 'us ers', id: '1' },
      { type: 'users', id: 'é' },
      { type: 'users', id: {} },
    ])
      expect(() => checkKey(bad)).toThrow(NotificationError)
    expect(() => notificationKeyOf({ notificationKey: () => ({ type: 'users' }) })).toThrow(
      NotificationError,
    )
  })

  it('routes: routeNotificationFor, then routeNotificationFor<Channel>, then the defaults', () => {
    const ping = new Ping({ n: 1 })
    expect(routeFor(new TestUser('1', 'ada@example.com', 'Ada'), 'mail', ping)).toEqual({
      address: 'ada@example.com',
      name: 'Ada',
    })
    expect(routeFor({ email: 'x@example.com' }, 'mail', ping)).toBe('x@example.com')
    expect(routeFor({ email: '' }, 'mail', ping)).toBeUndefined()
    expect(routeFor({}, 'slack', ping)).toBeUndefined()
    const specific = {
      email: 'default@example.com',
      routeNotificationForMail: () => 'billing@example.com',
      routeNotificationForWebPush: () => ({ endpoint: 'x' }),
    }
    expect(routeFor(specific, 'mail', ping)).toBe('billing@example.com')
    expect(routeFor(specific, 'web-push', ping)).toEqual({ endpoint: 'x' })
    const general = {
      routeNotificationFor: (channel: string) =>
        channel === 'mail' ? 'all@example.com' : undefined,
      routeNotificationForMail: () => 'never@example.com',
      email: 'never2@example.com',
    }
    expect(routeFor(general, 'mail', ping)).toBe('all@example.com')
    expect(
      routeFor({ routeNotificationFor: () => null, email: 'fallback@example.com' }, 'mail', ping),
    ).toBe('fallback@example.com')
  })

  it('locales come from preferredLocale()', () => {
    expect(localeOf(new TestUser('1', 'a@b.test', 'A', 'hi'))).toBe('hi')
    expect(localeOf({ preferredLocale: () => '' })).toBeUndefined()
    expect(localeOf({})).toBeUndefined()
  })

  it('notifiable() builds one from plain data', () => {
    const person = notifiable({
      type: 'contacts',
      id: 5,
      routes: { mail: 'c@example.com' },
      locale: 'de',
    })
    expect(notificationKeyOf(person)).toEqual({ type: 'contacts', id: '5' })
    expect(routeFor(person, 'mail', new Ping({ n: 1 }))).toBe('c@example.com')
    expect(routeFor(person, 'toString', new Ping({ n: 1 }))).toBeUndefined()
    expect(localeOf(person)).toBe('de')
    expect(Object.isFrozen(person)).toBe(true)
    expect(() => notifiable({ type: 'contacts', id: '' })).toThrow(NotificationError)
  })

  it('on-demand notifiables hold routes only, and need a sender to notify', async () => {
    const anonymous = new AnonymousNotifiable().route('mail', 'ops@example.com').locale('fr')
    expect(anonymous.routeNotificationFor('mail')).toBe('ops@example.com')
    expect(routeFor(anonymous, 'mail', new Ping({ n: 1 }))).toBe('ops@example.com')
    expect(routeFor(anonymous, 'slack', new Ping({ n: 1 }))).toBeUndefined()
    expect(localeOf(anonymous)).toBe('fr')
    expect([...anonymous.routes.keys()]).toEqual(['mail'])
    expect(thrown<NotificationError>(() => anonymous.route('Bad Channel', 'x')).hint).toContain(
      'Channel names',
    )
    expect(() => anonymous.route('mail', '')).toThrow(NotificationError)
    expect(thrown<NotificationError>(() => anonymous.notify(new Ping({ n: 1 }))).hint).toContain(
      'not attached',
    )
    expect(thrown<NotificationError>(() => anonymous.notifyNow(new Ping({ n: 1 }))).reason).toBe(
      'invalid_route',
    )
  })
})

describe('the cursor', () => {
  const id = '0b6c3f9a-1c2d-4e5f-8a9b-0c1d2e3f4a5b'

  it('round-trips a position', () => {
    expect(decodeCursor(encodeCursor({ createdAt: 1_764_403_200_000, id }))).toEqual({
      createdAt: 1_764_403_200_000,
      id,
    })
  })

  it('refuses anything it did not write (fuzzed)', () => {
    const encode = (value: unknown): string =>
      Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
    const bad = [
      '',
      'x'.repeat(201),
      'has space',
      'a+b/c=',
      Buffer.from('not json').toString('base64url'),
      encode({ createdAt: 1, id }),
      encode([1]),
      encode([1, id, 3]),
      encode(['1', id]),
      encode([-1, id]),
      encode([1.5, id]),
      encode([Number.MAX_SAFE_INTEGER + 2, id]),
      encode([1, id.toUpperCase()]),
      encode([1, "x' OR 1=1 --"]),
    ]
    for (const cursor of bad) expect(decodeCursor(cursor)).toBeUndefined()
    let seed = 7
    for (let round = 0; round < 500; round++) {
      // Park-Miller: exact in doubles, the same sequence on every run.
      seed = (seed * 48_271) % 2_147_483_647
      const bytes = Buffer.from(
        Buffer.alloc(1 + (seed % 60), seed % 256).map((byte, index) => (byte * (index + 3)) % 256),
      )
      const decoded = decodeCursor(bytes.toString('base64url'))
      if (decoded !== undefined) expect(decoded.id).toMatch(/^[0-9a-f-]{36}$/)
    }
  })
})

describe('MailNotification', () => {
  const t = (key: string, params?: Readonly<Record<string, string>>): string =>
    ({
      'notifications.mail.greeting': 'Hello!',
      'notifications.mail.greeting_error': 'Whoops!',
      'notifications.mail.salutation': 'Regards,',
      'notifications.mail.signature': params?.['app'] ?? '',
      'notifications.mail.action_fallback': `If "${params?.['action'] ?? ''}" fails:`,
    })[key] ?? key
  const options = {
    to: 'ada@example.com',
    appName: 'Acme',
    environment: 'production',
    fallbackSubject: 'Invoice paid',
    t,
  }

  it('renders lines around one button, with catalog greeting and signature', async () => {
    const draft = await renderMailable(
      new MailNotification()
        .line('Above.')
        .action('View', 'https://app.example.com/x?y=1&z=2')
        .lines(['Below.', 'Again.'])
        .toMailable(options),
      { to: [], cc: [], bcc: [] },
    )
    expect(draft.subject).toBe('Invoice paid')
    expect(draft.to).toEqual(['ada@example.com'])
    expect(draft.text).toBe(
      'Hello!\n\nAbove.\n\nView: https://app.example.com/x?y=1&z=2\n\nBelow.\n\nAgain.\n\nRegards,\nAcme',
    )
    const body = String(draft.html)
    expect(body.indexOf('Above.')).toBeLessThan(body.indexOf('href='))
    expect(body.indexOf('href=')).toBeLessThan(body.indexOf('Below.'))
    expect(body).toContain('href="https://app.example.com/x?y=1&amp;z=2"')
    expect(body).toContain('If &quot;View&quot; fails:')
    expect(body).toContain('#2563eb')
  })

  it('escapes every value: data in a line cannot inject markup', async () => {
    const draft = await renderMailable(
      new MailNotification()
        .greeting('<script>alert(1)</script>')
        .line('<img src=x onerror=alert(1)>')
        .action('"><b>x</b>', 'https://example.com/"onmouseover="x')
        .salutation('<i>bye</i>')
        .toMailable(options),
      { to: [], cc: [], bcc: [] },
    )
    const body = String(draft.html)
    expect(body).not.toContain('<script>')
    expect(body).not.toContain('<img')
    expect(body).not.toContain('<b>x</b>')
    expect(body).not.toContain('<i>bye</i>')
    expect(body).toContain('&lt;script&gt;')
    // The URL parser percent-encodes the quote: the attribute can't be broken out of.
    expect(body).not.toContain('"onmouseover')
  })

  it('error level, custom salutation and every envelope option', async () => {
    const attachment = Attachment.fromData('a,b\n', 'report.csv')
    const message = new MailNotification()
      .error()
      .subject('Failed')
      .salutation('Bye')
      .mailer('other')
      .from({ address: 'billing@example.com', name: 'Billing' })
      .replyTo('help@example.com')
      .cc('cc@example.com')
      .bcc(['bcc1@example.com', 'bcc2@example.com'])
      .attach(attachment)
      .header('X-Campaign', 'invoices')
    expect(message.mailerName).toBe('other')
    const draft = await renderMailable(message.toMailable(options), { to: [], cc: [], bcc: [] })
    expect(draft.subject).toBe('Failed')
    expect(draft.text).toBe('Whoops!\n\nBye')
    expect(String(draft.html)).toContain('Whoops!')
    expect(draft.from).toEqual({ address: 'billing@example.com', name: 'Billing' })
    expect(draft.replyTo).toBe('help@example.com')
    expect(draft.cc).toEqual(['cc@example.com'])
    expect(draft.bcc).toEqual(['bcc1@example.com', 'bcc2@example.com'])
    expect(draft.headers).toEqual({ 'X-Campaign': 'invoices' })
    expect(draft.attachments).toEqual([attachment])
    const success = await renderMailable(
      new MailNotification().success().action('Go', 'https://example.com').toMailable(options),
      { to: [], cc: [], bcc: [] },
    )
    expect(String(success.html)).toContain('#16a34a')
  })

  it('action links must be absolute https (http only in local/testing), without credentials', () => {
    expect(checkActionUrl('https://example.com/a', 'production')).toBe('https://example.com/a')
    expect(checkActionUrl('http://localhost:3000/a', 'local')).toBe('http://localhost:3000/a')
    expect(checkActionUrl('http://localhost/a', 'testing')).toBe('http://localhost/a')
    for (const url of [
      'http://example.com',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>',
      '/relative',
      'https://user:pass@example.com', // trufflehog:ignore
      'vbscript:x',
      'not a url',
    ])
      expect(thrown<NotificationError>(() => checkActionUrl(url, 'production')).reason).toBe(
        'invalid_action_url',
      )
    expect(() =>
      new MailNotification().action('x', 'javascript:alert(1)').toMailable(options),
    ).toThrow(NotificationError)
  })
})

describe('links in stored and broadcast data', () => {
  const bad = (data: NotificationData, environment = 'production') =>
    thrown<NotificationError>(() => checkNotificationLinks(data, 'toDatabase()', environment))

  it('knows the link keys: names, _/- suffixes, camel case, plurals', () => {
    for (const key of [
      'url',
      'URL',
      'href',
      'link',
      'links',
      'src',
      'action',
      'redirect',
      'action_url',
      'invoice-link',
      'actionUrl',
      'avatarSrc',
      'downloadURL',
      'imageUrls',
    ])
      expect(isLinkKey(key), key).toBe(true)
    for (const key of ['title', 'body', 'curl', 'hurl', 'actions', 'linked', 'unlinked_at', 'name'])
      expect(isLinkKey(key), key).toBe(false)
  })

  it('accepts https URLs, app paths and null; text elsewhere is never checked', () => {
    expect(() =>
      checkNotificationLinks(
        {
          url: 'https://app.example.com/invoices/1?x=1#y',
          link: '/invoices/1',
          action: { text: 'javascript:alert(1)', url: '/a' },
          links: ['/a', 'https://b.example.com'],
          title: 'javascript:alert(1)',
          body: '<script>alert(1)</script>',
          href: null,
        },
        'toDatabase()',
        'production',
      ),
    ).not.toThrow()
    expect(() =>
      checkNotificationLinks({ url: 'http://localhost:3000/a' }, 'toDatabase()', 'local'),
    ).not.toThrow()
  })

  it('refuses script, data and look-alike values under any link key, at any depth', () => {
    for (const value of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'blob:https://app.example.com/1',
      'file:///etc/passwd',
      '//evil.example/a',
      '/\\evil.example/a',
      '/a b',
      'http://evil.example',
      'https://user:pass@app.example.com', // trufflehog:ignore
      'invoices/1',
      '',
    ]) {
      expect(bad({ url: value }).reason, JSON.stringify(value)).toBe('invalid_action_url')
    }
    expect(bad({ action: { url: 'javascript:alert(1)' } }).params).toMatchObject({
      path: 'toDatabase().action.url',
    })
    expect(bad({ items: [{ actionUrl: 'javascript:x' }] }).params).toMatchObject({
      path: 'toDatabase().items[0].actionUrl',
    })
    expect(bad({ links: ['/ok', 'javascript:x'] }).params).toMatchObject({
      path: 'toDatabase().links[1]',
    })
    expect(bad({ action: 'javascript:alert(1)' }).reason).toBe('invalid_action_url')
  })
})

describe('config', () => {
  it('fills every default without a file', () => {
    expect(resolveNotificationsConfig(undefined)).toEqual({
      table: 'notifications',
      afterCommit: false,
      maxBytes: 16_384,
      pruneDays: 90,
      bell: { userType: 'users', perPage: 20, maxPerPage: 100, countCap: 1000 },
    })
  })

  it('reads every key and refuses bad values, naming the key', () => {
    const config = resolveNotificationsConfig({
      table: 'inbox',
      after_commit: true,
      database: { max_bytes: 4096 },
      prune: { days: 30 },
      bell: { user_type: 'members', per_page: 10, max_per_page: 50, count_cap: 99 },
    })
    expect(config).toMatchObject({
      table: 'inbox',
      afterCommit: true,
      maxBytes: 4096,
      pruneDays: 30,
    })
    expect(config.bell).toEqual({ userType: 'members', perPage: 10, maxPerPage: 50, countCap: 99 })
    const bad: readonly [unknown, string][] = [
      ['x', 'notifications'],
      [{ table: 'bad table' }, 'notifications.table'],
      [{ table: 'x; DROP' }, 'notifications.table'],
      [{ after_commit: 'yes' }, 'notifications.after_commit'],
      [{ database: [] }, 'notifications.database'],
      [{ database: { max_bytes: 10 } }, 'notifications.database.max_bytes'],
      [{ prune: { days: 0 } }, 'notifications.prune.days'],
      [{ bell: { per_page: 1.5 } }, 'notifications.bell.per_page'],
      [{ bell: { per_page: 60, max_per_page: 50 } }, 'notifications.bell.per_page'],
      [{ bell: { user_type: 'a b' } }, 'notifications.bell.user_type'],
      [{ bell: { count_cap: 0 } }, 'notifications.bell.count_cap'],
    ]
    for (const [value, key] of bad) {
      const error = thrown<Error & { code: string; hint: string }>(() =>
        resolveNotificationsConfig(value),
      )
      expect(error.code).toBe('invalid_notifications_config')
      expect(error.message).toContain(key)
      expect(error.hint).toContain(key)
    }
  })
})

describe('the channel registry', () => {
  const factory = () => ({ name: 'slack', send: async () => ({ status: 'sent' as const }) })

  it('adds channels until sealed, refusing bad and duplicate names', () => {
    const registry = new NotificationChannelRegistry()
    registry.extend('slack', factory).extend('web-push', factory)
    expect([...registry.factories.keys()]).toEqual(['slack', 'web-push'])
    const code = (run: () => unknown): string => thrown<Error & { code: string }>(run).code
    expect(code(() => registry.extend('Slack!', factory))).toBe('invalid_notification_channel_name')
    expect(code(() => registry.extend('mail', factory))).toBe('duplicate_notification_channel')
    expect(code(() => registry.extend('slack', factory))).toBe('duplicate_notification_channel')
    expect(
      code(() =>
        registry.extend('teams', 'nope' as unknown as Parameters<typeof registry.extend>[1]),
      ),
    ).toBe('invalid_notification_channel')
    registry.seal()
    expect(code(() => registry.extend('teams', factory))).toBe('notification_channel_after_boot')
  })
})

describe('errors', () => {
  it('carry reason, hint and primitive params only', () => {
    const error = invalidNotification('message_missing', 'Add toMail().', { channel: 'mail' })
    expect(error).toBeInstanceOf(NotificationError)
    expect(error.code).toBe('notification_invalid')
    expect(error.describe()).toBe(
      'notification_invalid (message_missing; channel=mail)\n  → Add toMail().',
    )
    expect(invalidNotification('type_missing', 'x').describe()).toBe(
      'notification_invalid (type_missing)\n  → x',
    )
    expect(isNotificationError(error)).toBe(true)
    const copy = Object.assign(new Error('x'), {
      name: 'NotificationError',
      hint: 'h',
      reason: 'r',
    })
    expect(isNotificationError(copy)).toBe(true)
    expect(isNotificationError(new Error('x'))).toBe(false)
    expect(isNotificationError('x')).toBe(false)
    expect(error.reports).toEqual([])
  })

  it('ping data stays typed', () => {
    const data: NotificationData = new Ping({ n: 3 }).data
    expect(data).toEqual({ n: 3 })
  })
})
