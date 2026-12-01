/**
 * Mail transports from packages, Laravel's `Mail::extend('ses', …)`: a package registers a
 * transport name and a factory in its provider's `register()`, and any mailer in
 * `config/mail.ts` can then say `{ transport: 'ses', region: 'eu-west-1' }`.
 *
 * ```ts
 * override register(app: Application): void {
 *   app.make(MailDriverRegistryToken).extend('ses', (config, context) => new SesTransport(config))
 * }
 * ```
 *
 * Same rules as the cache driver registry (`cache/drivers.ts`), each a `BootError` naming the fix:
 * - a name that isn't lowercase letters, digits, `-` or `_`;
 * - replacing a built-in transport (`smtp`, `log`, `array`) or registering a name twice (silently
 *   swapping a transport would change where mail goes);
 * - registering after the mail manager was built (`register()` is the place).
 *
 * @module
 */

import type { Logger } from '../contracts/logger.ts'
import type { Clock } from '../core/clock.ts'
import { type Token, token } from '../core/container.ts'
import { BootError } from '../foundation/boot-error.ts'
import type { MailTransport } from './contract.ts'

/**
 * What a transport factory gets besides the mailer's own settings.
 *
 * @example
 * const context: MailDriverContext = { mailer: 'ses', basePath: '/srv/app', environment: 'production', logger, clock }
 */
export interface MailDriverContext {
  /** The mailer's name in `config/mail.ts` (`mailers.<name>`). */
  readonly mailer: string
  /** The app root. */
  readonly basePath: string
  /** `APP_ENV` (`local`, `testing`, `production`…). */
  readonly environment: string
  /** The app's logger. Never log credentials or bodies through it. */
  readonly logger: Logger
  readonly clock: Clock
}

/**
 * Builds one transport from its `config/mail.ts` entry (every key, `transport` included;
 * unchecked: validate what you read). Called once, the first time the mailer is used.
 *
 * @example
 * const factory: MailTransportFactory = (config) => new SesTransport(config)
 */
export type MailTransportFactory = (
  config: Readonly<Record<string, unknown>>,
  context: MailDriverContext,
) => MailTransport

/** The transports the framework ships; packages can't take these names. */
export const BUILT_IN_MAIL_TRANSPORTS: readonly string[] = Object.freeze(['smtp', 'log', 'array'])

const DRIVER_NAME = /^[a-z][a-z0-9_-]{0,63}$/

/**
 * The mail transports packages added. One per app (the container token below).
 *
 * @example
 * registry.extend('postmark', (config) => new PostmarkTransport(config))
 */
export class MailDriverRegistry {
  readonly #factories = new Map<string, MailTransportFactory>()
  #sealed = false

  /**
   * Add a transport. Call it in a provider's `register()`.
   *
   * @example
   * app.make(MailDriverRegistryToken).extend('ses', factory)
   */
  extend(transport: string, factory: MailTransportFactory): this {
    if (!DRIVER_NAME.test(transport))
      throw new BootError(
        'invalid_mail_driver_name',
        `"${transport.slice(0, 80)}" is not a valid mail transport name.`,
        'Use lowercase letters, digits, "-" or "_", starting with a letter (for example "ses").',
      )
    if (typeof factory !== 'function')
      throw new BootError(
        'invalid_mail_driver',
        `The mail transport "${transport}" was registered without a factory function.`,
        'Pass (config, context) => MailTransport as the second argument.',
      )
    if (BUILT_IN_MAIL_TRANSPORTS.includes(transport) || this.#factories.has(transport))
      throw new BootError(
        'duplicate_mail_driver',
        `The mail transport "${transport}" already exists.`,
        BUILT_IN_MAIL_TRANSPORTS.includes(transport)
          ? 'smtp, log and array are built in; give your transport its own name.'
          : 'Two providers registered the same transport. Keep one of them in bootstrap/providers.ts.',
      )
    if (this.#sealed)
      throw new BootError(
        'mail_driver_after_boot',
        `The mail transport "${transport}" was registered after the mail manager was built.`,
        "Register mail transports in a provider's register() method.",
      )
    this.#factories.set(transport, factory)
    return this
  }

  /** The registered transports, by name. */
  get factories(): ReadonlyMap<string, MailTransportFactory> {
    return this.#factories
  }

  /** Refuse further transports (the app calls this when it builds the mail manager). */
  seal(): void {
    this.#sealed = true
  }
}

/**
 * The container token for the app's mail transport registry. Bound when the app is created, so
 * providers can use it in `register()`.
 *
 * @example
 * app.make(MailDriverRegistryToken).extend('ses', factory)
 */
export const MailDriverRegistryToken: Token<MailDriverRegistry> =
  token<MailDriverRegistry>('strutvane.mail.drivers')
