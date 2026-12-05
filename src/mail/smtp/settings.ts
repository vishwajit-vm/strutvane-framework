/**
 * SMTP settings: one `config/mail.ts` smtp mailer (or the `MAIL_*` keys) turned into checked
 * connection settings, including **the TLS decision**.
 *
 * | Setting | Meaning |
 * |---|---|
 * | `url` (`MAIL_URL`) | `smtp://user:pass@host:port` or `smtps://…`; wins over the discrete keys | // trufflehog:ignore
 * | `scheme` (`MAIL_SCHEME`) | `smtp` (STARTTLS when offered) or `smtps` (implicit TLS); unset: `smtps` on port 465 |
 * | `host`, `port` | default `127.0.0.1`, `2525` |
 * | `username`, `password` | SMTP AUTH (PLAIN, else LOGIN) |
 * | `encryption` (`MAIL_ENCRYPTION`) | `tls`/`starttls`: STARTTLS required; `ssl`/`smtps`: implicit TLS; `none`/`null`: never STARTTLS |
 * | `timeout` (`MAIL_TIMEOUT`) | seconds per SMTP step, default 30; `connectTimeout` default 10 |
 * | `localDomain` (`MAIL_EHLO_DOMAIN`) | the EHLO name; default the `APP_URL` host |
 * | `tlsCa` (`MAIL_TLS_CA`) | a PEM CA bundle (private CA); verification is never turned off |
 * | `allowPlaintext` (`MAIL_ALLOW_PLAINTEXT`) | the explicit opt-out from the TLS requirement |
 *
 * **When is TLS required?** Unless `allowPlaintext` is set, a mailer must reach a secure channel
 * (implicit TLS, or STARTTLS that succeeded) before `AUTH` or `MAIL FROM` when the host is not
 * loopback **and** either the environment is not a development one (`local`, `testing`) or
 * credentials are configured. `encryption: 'tls'` always requires STARTTLS. So Mailpit on
 * `localhost` or a Docker service name works in development, production can't silently send in
 * clear text, and a password never crosses a network unencrypted.
 *
 * @module
 */
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import { BootError } from '../../foundation/boot-error.ts'

/**
 * Checked SMTP connection settings. Holds the password: never log this object (use
 * {@link describeSmtp}).
 *
 * @example
 * const settings = smtpSettings(entry, { mailer: 'smtp', environment: 'production', basePath, appUrl })
 */
export interface SmtpSettings {
  readonly host: string
  readonly port: number
  /** Connect with TLS straight away (SMTPS, port 465). */
  readonly implicitTls: boolean
  /** Whether to upgrade a plain connection: never, when the server offers it, or always. */
  readonly startTls: 'never' | 'opportunistic' | 'required'
  /** Refuse to authenticate or send without TLS (see the module docs). */
  readonly requireTls: boolean
  readonly username?: string
  readonly password?: string
  /** The EHLO name: a host name or an address literal (`[127.0.0.1]`). */
  readonly localDomain: string
  readonly connectTimeoutMs: number
  /** Per SMTP step (each reply). */
  readonly commandTimeoutMs: number
  /** The whole send, from connect to the answer to the message. */
  readonly totalTimeoutMs: number
  /** Extra trusted CA certificates (PEM). */
  readonly ca?: string
}

/**
 * What {@link smtpSettings} needs besides the mailer entry.
 *
 * @example
 * const context: SmtpContext = { mailer: 'smtp', environment: 'local', basePath: '/srv/app', appUrl: 'http://localhost' }
 */
export interface SmtpContext {
  readonly mailer: string
  readonly environment: string
  readonly basePath: string
  readonly appUrl: string
}

/** Environments where plain-text SMTP to a non-loopback host (Mailpit in Docker) is fine. */
export const DEVELOPMENT_ENVIRONMENTS: ReadonlySet<string> = new Set([
  'local',
  'testing',
  'test',
  'development',
])

const HOSTNAME =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/
const MAX_TIMEOUT_SECONDS = 600
const DEFAULT_TOTAL_TIMEOUT_MS = 5 * 60_000

/**
 * Whether `host` is this machine (`localhost`, `127.0.0.0/8`, `::1`).
 *
 * @example
 * isLoopback('127.0.0.1') // true
 * isLoopback('mailpit') // false
 */
export function isLoopback(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase()
  return (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare === '::1' ||
    (isIP(bare) === 4 && bare.startsWith('127.'))
  )
}

/**
 * Check one smtp mailer entry and decide its TLS policy. Throws `invalid_mail_config` naming the
 * key (never its value: URLs and passwords are secrets).
 *
 * @example
 * smtpSettings({ transport: 'smtp', host: 'smtp.example.com', port: 587, encryption: 'tls' }, context)
 */
export function smtpSettings(
  entry: Readonly<Record<string, unknown>>,
  context: SmtpContext,
): SmtpSettings {
  const key = (name: string): string => `mail.mailers.${context.mailer}.${name}`
  const fromUrl = parseUrl(entry['url'], key('url'))
  const host = fromUrl?.host ?? optionalString(entry['host'], key('host')) ?? '127.0.0.1'
  if (!isValidHost(host)) throw invalid(`${key('host')} must be a host name or an IP address.`)
  const scheme = fromUrl?.scheme ?? optionalString(entry['scheme'], key('scheme'))
  if (scheme !== undefined && scheme !== 'smtp' && scheme !== 'smtps')
    throw invalid(`${key('scheme')} must be "smtp" or "smtps".`)
  const encryption = readEncryption(entry['encryption'], key('encryption'))
  const port =
    fromUrl?.port ??
    readInteger(entry['port'], key('port'), 1, 65_535) ??
    defaultPort(scheme, encryption)
  const implicitTls =
    scheme === 'smtps' || encryption === 'implicit' || (scheme === undefined && port === 465)
  if (implicitTls && (scheme === 'smtp' || encryption === 'starttls'))
    throw invalid(
      `${key('scheme')} and ${key('encryption')} disagree: STARTTLS can't be used on an implicit-TLS (smtps) connection.`,
    )
  const username = fromUrl?.username ?? optionalString(entry['username'], key('username'))
  const password = fromUrl?.password ?? optionalString(entry['password'], key('password'))
  if (password !== undefined && username === undefined)
    throw invalid(`${key('password')} is set without ${key('username')} (MAIL_USERNAME).`)
  const allowPlaintext = readBoolean(entry['allowPlaintext'], key('allowPlaintext')) ?? false
  const startTls: SmtpSettings['startTls'] = implicitTls
    ? 'never'
    : encryption === 'starttls'
      ? 'required'
      : encryption === 'none'
        ? 'never'
        : 'opportunistic'
  const requireTls =
    !implicitTls &&
    (startTls === 'required' ||
      (!allowPlaintext &&
        !isLoopback(host) &&
        (!DEVELOPMENT_ENVIRONMENTS.has(context.environment) || username !== undefined)))
  if (requireTls && startTls === 'never')
    throw new BootError(
      'mail_tls_required',
      `${key('encryption')} turns TLS off, but this mailer must use TLS (a remote host${username === undefined ? '' : ' with credentials'} in the "${context.environment}" environment).`,
      'Use MAIL_ENCRYPTION=tls (STARTTLS) or MAIL_SCHEME=smtps. Only if the network path is trusted, opt out explicitly with MAIL_ALLOW_PLAINTEXT=true.',
    )
  const timeout = readInteger(entry['timeout'], key('timeout'), 1, MAX_TIMEOUT_SECONDS) ?? 30
  const connectTimeout =
    readInteger(entry['connectTimeout'], key('connectTimeout'), 1, MAX_TIMEOUT_SECONDS) ?? 10
  const localDomain = readLocalDomain(entry['localDomain'], key('localDomain'), context.appUrl)
  const ca = readCa(entry['tlsCa'], key('tlsCa'), context.basePath)
  return Object.freeze({
    host: host.replace(/^\[|\]$/g, ''),
    port,
    implicitTls,
    startTls,
    requireTls,
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    localDomain,
    connectTimeoutMs: connectTimeout * 1000,
    commandTimeoutMs: timeout * 1000,
    totalTimeoutMs: Math.max(DEFAULT_TOTAL_TIMEOUT_MS, timeout * 1000 * 4),
    ...(ca === undefined ? {} : { ca }),
  })
}

/**
 * The settings without secrets, for `mail:test` and logs.
 *
 * @example
 * describeSmtp(settings) // 'smtp.example.com:587 (STARTTLS required, auth as user)'
 */
export function describeSmtp(settings: SmtpSettings): string {
  const tls = settings.implicitTls
    ? 'implicit TLS'
    : settings.startTls === 'required' || settings.requireTls
      ? 'STARTTLS required'
      : settings.startTls === 'never'
        ? 'no TLS'
        : 'STARTTLS when offered'
  return `${settings.host}:${settings.port} (${tls}${settings.username === undefined ? '' : ', with AUTH'})`
}

function isValidHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '')
  return isIP(bare) !== 0 || HOSTNAME.test(bare)
}

function defaultPort(scheme: string | undefined, encryption: Encryption | undefined): number {
  if (scheme === 'smtps' || encryption === 'implicit') return 465
  return 2525
}

type Encryption = 'starttls' | 'implicit' | 'none'

function readEncryption(value: unknown, key: string): Encryption | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw invalid(`${key} must be tls, ssl or none.`)
  const lower = value.toLowerCase()
  if (lower === 'tls' || lower === 'starttls') return 'starttls'
  if (lower === 'ssl' || lower === 'smtps') return 'implicit'
  if (lower === 'none' || lower === 'null' || lower === 'false') return 'none'
  throw invalid(
    `${key} must be "tls" (STARTTLS), "ssl" (implicit TLS) or "none"; MAIL_SCHEME=smtps is the modern way to ask for implicit TLS.`,
  )
}

function parseUrl(
  value: unknown,
  key: string,
):
  | {
      readonly scheme: 'smtp' | 'smtps'
      readonly host: string
      readonly port: number
      readonly username?: string
      readonly password?: string
    }
  | undefined {
  if (value === undefined || value === null || value === '') return undefined
  // The URL may hold a password: errors name the key only.
  if (typeof value !== 'string' || !URL.canParse(value))
    throw invalid(`${key} (MAIL_URL) must be a URL such as smtp://user:pass@smtp.example.com:587.`) // trufflehog:ignore
  const url = new URL(value)
  const scheme = url.protocol.slice(0, -1)
  if (scheme !== 'smtp' && scheme !== 'smtps')
    throw invalid(`${key} (MAIL_URL) must start with smtp:// or smtps://.`)
  if (url.hostname === '') throw invalid(`${key} (MAIL_URL) has no host.`)
  let username: string | undefined
  let password: string | undefined
  try {
    username = url.username === '' ? undefined : decodeURIComponent(url.username)
    password = url.password === '' ? undefined : decodeURIComponent(url.password)
  } catch {
    throw invalid(`${key} (MAIL_URL) has a badly percent-encoded user name or password.`)
  }
  return {
    scheme,
    host: url.hostname,
    port: url.port === '' ? (scheme === 'smtps' ? 465 : 25) : Number(url.port),
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
  }
}

function readLocalDomain(value: unknown, key: string, appUrl: string): string {
  const given = optionalString(value, key)
  if (given !== undefined) {
    if (/^\[[0-9a-fA-F:.]+\]$/.test(given) && isIP(given.slice(1, -1)) !== 0) return given
    if (!HOSTNAME.test(given)) throw invalid(`${key} (MAIL_EHLO_DOMAIN) must be a host name.`)
    return given
  }
  const host = URL.canParse(appUrl) ? new URL(appUrl).hostname.replace(/^\[|\]$/g, '') : ''
  if (isIP(host) === 4) return `[${host}]`
  if (isIP(host) === 6) return `[IPv6:${host}]`
  return HOSTNAME.test(host) ? host : 'localhost'
}

function readCa(value: unknown, key: string, basePath: string): string | undefined {
  const path = optionalString(value, key)
  if (path === undefined) return undefined
  const full = isAbsolute(path) ? path : resolve(basePath, path)
  let pem: string
  try {
    pem = readFileSync(full, 'utf8')
  } catch {
    throw invalid(`${key} (MAIL_TLS_CA) names a file that can't be read.`)
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----'))
    throw invalid(`${key} (MAIL_TLS_CA) must be a PEM file with at least one certificate.`)
  return pem
}

function optionalString(value: unknown, key: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw invalid(`${key} must be text.`)
  if (/[\r\n\0]/.test(value)) throw invalid(`${key} must not contain line breaks.`)
  return value
}

function readInteger(value: unknown, key: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const number = typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : value
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max)
    throw invalid(`${key} must be a whole number from ${min} to ${max}.`)
  return number
}

function readBoolean(value: unknown, key: string): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  throw invalid(`${key} must be true or false.`)
}

function invalid(message: string): BootError {
  return new BootError(
    'invalid_mail_config',
    message,
    'Fix the mailer in config/mail.ts or the MAIL_* keys in .env (node strut mail:test checks the result).',
  )
}
