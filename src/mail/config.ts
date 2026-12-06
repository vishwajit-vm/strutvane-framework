/**
 * `config/mail.ts` (Laravel's `config/mail.php`): named mailers, the default one, the global From
 * and the limits. Without the file, the same shape is built from the `MAIL_*` keys
 * ({@link mailConfigFromEnv}), so the installer's `MAIL_MAILER`, `MAIL_HOST` and `MAIL_PORT` work in
 * any app.
 *
 * ```ts
 * // config/mail.ts
 * export default defineConfig((env) => ({
 *   default: env.string('MAIL_MAILER', 'log'),
 *   mailers: {
 *     smtp: {
 *       transport: 'smtp',
 *       url: env.optional('MAIL_URL'),
 *       scheme: env.optional('MAIL_SCHEME'),
 *       host: env.string('MAIL_HOST', '127.0.0.1'),
 *       port: env.integer('MAIL_PORT', 2525),
 *       username: env.optional('MAIL_USERNAME'),
 *       password: env.optional('MAIL_PASSWORD'),
 *       encryption: env.optional('MAIL_ENCRYPTION'),
 *       timeout: env.integer('MAIL_TIMEOUT', 30),
 *       localDomain: env.optional('MAIL_EHLO_DOMAIN'),
 *       tlsCa: env.optional('MAIL_TLS_CA'),
 *       allowPlaintext: env.boolean('MAIL_ALLOW_PLAINTEXT', false),
 *     },
 *     log: { transport: 'log' },
 *     array: { transport: 'array' },
 *   },
 *   from: { address: env.string('MAIL_FROM_ADDRESS', 'hello@example.com'), name: env.string('MAIL_FROM_NAME', 'Example') },
 * }) satisfies MailConfig)
 * ```
 *
 * The whole config is checked at boot: an unknown default mailer or transport, a bad port, scheme,
 * encryption, limit or From address stops the boot with a `BootError` naming the key (never a
 * secret value). Transports themselves are created on first use.
 *
 * @module
 */
import { BootError } from '../foundation/boot-error.ts'
import type { EnvSource } from '../foundation/env.ts'
import { closestMatch } from '../support/str.ts'
import { type MailAddress, parseAddress } from './address.ts'
import type { MailTransportFactory } from './drivers.ts'
import { isMailError } from './errors.ts'
import { DEFAULT_MAIL_LIMITS, type MailLimits } from './message.ts'
import { DEVELOPMENT_ENVIRONMENTS, type SmtpSettings, smtpSettings } from './smtp/settings.ts'

/**
 * The transports a mailer can use: the built-in ones or one a package registered.
 *
 * @example
 * const transport: MailTransportName = 'smtp'
 */
export type MailTransportName = 'smtp' | 'log' | 'array' | (string & {})

/**
 * One mailer in `config/mail.ts`. The smtp keys are documented in `mail/smtp/settings.ts`; a
 * package transport gets the whole entry.
 *
 * @example
 * const mailer: MailerConfig = { transport: 'smtp', host: 'smtp.example.com', port: 587, encryption: 'tls' }
 */
export interface MailerConfig {
  readonly transport: MailTransportName
  readonly url?: string | undefined
  readonly scheme?: string | undefined
  readonly host?: string | undefined
  readonly port?: number | undefined
  readonly username?: string | undefined
  readonly password?: string | undefined
  readonly encryption?: string | null | undefined
  /** Seconds per SMTP step (default 30). */
  readonly timeout?: number | undefined
  /** Seconds to connect (default 10). */
  readonly connectTimeout?: number | undefined
  readonly localDomain?: string | undefined
  readonly tlsCa?: string | undefined
  readonly allowPlaintext?: boolean | undefined
  /**
   * `log` only: also write the subject, the addresses (from, to, cc, bcc), the attachment file
   * names and the text and HTML bodies. Unset (or `MAIL_LOG_BODIES` empty): on in the development
   * environments (`local`, `development`, `testing`, `test`), off in every other one. `true` / `1`
   * and `false` / `0` win in any environment, so `MAIL_LOG_BODIES=true` turns them on in
   * production too.
   */
  readonly bodies?: boolean | undefined
  /** `array` only: most mails kept (default 1,000). */
  readonly max?: number | undefined
  /** Settings for a package transport. */
  readonly [option: string]: unknown
}

/**
 * The shape of `config/mail.ts`.
 *
 * @example
 * const mail: MailConfig = { default: 'log', mailers: { log: { transport: 'log' } } }
 */
export interface MailConfig {
  /** The default mailer's name. Default `log`. */
  readonly default?: string
  readonly mailers?: Readonly<Record<string, MailerConfig>>
  /** The global From. */
  readonly from?: { readonly address: string; readonly name?: string | undefined }
  readonly limits?: Partial<MailLimits>
}

/**
 * One checked mailer.
 *
 * @example
 * resolved.mailers.get('smtp')?.transport // 'smtp'
 */
export interface ResolvedMailer {
  readonly name: string
  readonly transport: string
  /** The entry as written (package transports get it). */
  readonly options: Readonly<Record<string, unknown>>
  /** smtp mailers only. */
  readonly smtp?: SmtpSettings
  /** log mailers only. */
  readonly bodies?: boolean
  /** array mailers only. */
  readonly max?: number
}

/**
 * The checked mail config.
 *
 * @example
 * resolveMailConfig(app.config('mail'), context).default // 'smtp'
 */
export interface ResolvedMailConfig {
  readonly default: string
  readonly mailers: ReadonlyMap<string, ResolvedMailer>
  readonly from?: MailAddress
  readonly limits: MailLimits
}

/**
 * What {@link resolveMailConfig} needs besides the config tree.
 *
 * @example
 * const context: MailConfigContext = { environment: 'local', basePath, appUrl: 'http://localhost', drivers: new Map() }
 */
export interface MailConfigContext {
  readonly environment: string
  readonly basePath: string
  readonly appUrl: string
  /** Transports packages registered. */
  readonly drivers: ReadonlyMap<string, MailTransportFactory>
}

const BUILT_IN: readonly string[] = ['smtp', 'log', 'array']
const MAX_LIMIT = 1024 * 1024 * 1024

/**
 * The mail config the `MAIL_*` keys describe, used when the app has no `config/mail.ts`.
 *
 * @example
 * mailConfigFromEnv({ MAIL_MAILER: 'smtp', MAIL_HOST: 'mailpit', MAIL_PORT: '1025' }).default // 'smtp'
 */
export function mailConfigFromEnv(env: EnvSource): Readonly<Record<string, unknown>> {
  const read = (key: string): string | undefined => {
    const value = env[key]
    return value === undefined || value === '' ? undefined : value
  }
  return {
    default: read('MAIL_MAILER') ?? 'log',
    mailers: {
      smtp: {
        transport: 'smtp',
        url: read('MAIL_URL'),
        scheme: read('MAIL_SCHEME'),
        host: read('MAIL_HOST') ?? '127.0.0.1',
        // Text values are checked (and numbers parsed) by the smtp settings, naming the key.
        port: read('MAIL_PORT'),
        username: read('MAIL_USERNAME'),
        password: read('MAIL_PASSWORD'),
        encryption: read('MAIL_ENCRYPTION'),
        timeout: read('MAIL_TIMEOUT'),
        localDomain: read('MAIL_EHLO_DOMAIN'),
        tlsCa: read('MAIL_TLS_CA'),
        allowPlaintext: read('MAIL_ALLOW_PLAINTEXT'),
      },
      log: { transport: 'log', bodies: read('MAIL_LOG_BODIES') },
      array: { transport: 'array' },
    },
    from: {
      address: read('MAIL_FROM_ADDRESS') ?? 'hello@example.com',
      name: read('MAIL_FROM_NAME') ?? read('APP_NAME') ?? 'Example',
    },
  }
}

/**
 * Check the `mail` config tree (typed or not) and resolve every mailer's settings.
 *
 * @example
 * const config = resolveMailConfig(mailConfigFromEnv(env), { environment: 'local', basePath, appUrl, drivers: new Map() })
 */
export function resolveMailConfig(value: unknown, context: MailConfigContext): ResolvedMailConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw invalid('config/mail.ts must export an object such as { default, mailers, from }.')
  const record = value as Record<string, unknown>
  const rawMailers = record['mailers'] ?? {}
  if (typeof rawMailers !== 'object' || rawMailers === null || Array.isArray(rawMailers))
    throw invalid('mail.mailers must map mailer names to { transport }.')
  const entries: Record<string, unknown> = {
    log: { transport: 'log' },
    array: { transport: 'array' },
    ...(rawMailers as Record<string, unknown>),
  }
  const mailers = new Map<string, ResolvedMailer>()
  for (const [name, entry] of Object.entries(entries))
    mailers.set(name, resolveMailer(name, entry, context))
  const defaultName = record['default'] ?? 'log'
  if (typeof defaultName !== 'string' || defaultName === '')
    throw invalid('mail.default must be a mailer name (MAIL_MAILER).')
  if (!mailers.has(defaultName)) throw unknownMailer(defaultName, [...mailers.keys()])
  const from = readFrom(record['from'])
  return Object.freeze({
    default: defaultName,
    mailers,
    ...(from === undefined ? {} : { from }),
    limits: readLimits(record['limits']),
  })
}

function resolveMailer(name: string, entry: unknown, context: MailConfigContext): ResolvedMailer {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
    throw invalid(`mail.mailers.${name} must be an object such as { transport: 'smtp' }.`)
  const options = entry as Readonly<Record<string, unknown>>
  const transport = options['transport']
  if (
    typeof transport !== 'string' ||
    (!BUILT_IN.includes(transport) && !context.drivers.has(transport))
  )
    throw unknownTransport(name, transport, context.drivers)
  const base = { name, transport, options }
  if (transport === 'smtp')
    return Object.freeze({
      ...base,
      smtp: smtpSettings(options, {
        mailer: name,
        environment: context.environment,
        basePath: context.basePath,
        appUrl: context.appUrl,
      }),
    })
  if (transport === 'log') {
    const bodies = readBoolean(options['bodies'], `mail.mailers.${name}.bodies`)
    return Object.freeze({
      ...base,
      bodies: bodies ?? DEVELOPMENT_ENVIRONMENTS.has(context.environment),
    })
  }
  if (transport === 'array') {
    const max = options['max'] ?? 1000
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > 100_000)
      throw invalid(`mail.mailers.${name}.max must be a whole number from 1 to 100000.`)
    return Object.freeze({ ...base, max })
  }
  return Object.freeze(base)
}

function readFrom(value: unknown): MailAddress | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value))
    throw invalid('mail.from must be { address, name }.')
  const record = value as { address?: unknown; name?: unknown }
  if (record.address === undefined || record.address === '') return undefined
  if (
    typeof record.address !== 'string' ||
    (record.name !== undefined && record.name !== null && typeof record.name !== 'string')
  )
    throw invalid(
      'mail.from must be { address, name } with text values (MAIL_FROM_ADDRESS, MAIL_FROM_NAME).',
    )
  try {
    return parseAddress({ address: record.address, name: record.name ?? undefined }, 'from')
  } catch (error) {
    if (!isMailError(error)) throw error
    throw new BootError(
      'invalid_mail_config',
      `mail.from (MAIL_FROM_ADDRESS / MAIL_FROM_NAME) is not valid: ${error.hint}`,
      'Use a bare address such as hello@example.com in MAIL_FROM_ADDRESS and the name in MAIL_FROM_NAME.',
    )
  }
}

function readLimits(value: unknown): MailLimits {
  if (value === undefined || value === null) return DEFAULT_MAIL_LIMITS
  if (typeof value !== 'object' || Array.isArray(value))
    throw invalid('mail.limits must be { messageBytes, attachmentBytes, attachments, recipients }.')
  const record = value as Record<string, unknown>
  const pick = (key: keyof MailLimits): number => {
    const given = record[key]
    if (given === undefined) return DEFAULT_MAIL_LIMITS[key]
    if (typeof given !== 'number' || !Number.isInteger(given) || given < 1 || given > MAX_LIMIT)
      throw invalid(`mail.limits.${key} must be a whole number from 1 to ${MAX_LIMIT}.`)
    return given
  }
  for (const key of Object.keys(record))
    if (!(key in DEFAULT_MAIL_LIMITS))
      throw invalid(
        `mail.limits.${key} is not a known limit (messageBytes, attachmentBytes, attachments, recipients).`,
      )
  return Object.freeze({
    messageBytes: pick('messageBytes'),
    attachmentBytes: pick('attachmentBytes'),
    attachments: pick('attachments'),
    recipients: pick('recipients'),
  })
}

function readBoolean(value: unknown, key: string): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  throw invalid(`${key} must be true or false.`)
}

/**
 * The friendly error for a mailer name that isn't configured.
 *
 * @example
 * throw unknownMailer('smpt', ['smtp', 'log']) // Did you mean "smtp"?
 */
export function unknownMailer(name: string, names: readonly string[]): BootError {
  const suggestion = closestMatch(name, names)
  return new BootError(
    'unknown_mailer',
    `There is no "${name}" mailer.`,
    suggestion === undefined
      ? `The mailers are: ${[...names].sort().join(', ')} (config/mail.ts, MAIL_MAILER).`
      : `Did you mean "${suggestion}"?`,
  )
}

function unknownTransport(
  mailer: string,
  transport: unknown,
  drivers: ReadonlyMap<string, MailTransportFactory>,
): BootError {
  const known = [...BUILT_IN, ...drivers.keys()]
  const suggestion = typeof transport === 'string' ? closestMatch(transport, known) : undefined
  return new BootError(
    'unknown_mail_transport',
    `The "${mailer}" mailer uses the transport ${JSON.stringify(transport) ?? 'undefined'}, which doesn't exist.`,
    suggestion !== undefined
      ? `Did you mean "${suggestion}"?`
      : `Use one of: ${known.join(', ')}. Other transports (ses, postmark, resend) come from packages.`,
  )
}

function invalid(message: string): BootError {
  return new BootError(
    'invalid_mail_config',
    message,
    "Example: defineConfig((env) => ({ default: env.string('MAIL_MAILER', 'log'), mailers: { smtp: { transport: 'smtp', host: env.string('MAIL_HOST', '127.0.0.1'), port: env.integer('MAIL_PORT', 2525) } } }))",
  )
}
