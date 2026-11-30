/**
 * Binding mail into an application at boot.
 *
 * The config (`config/mail.ts`, or the `MAIL_*` keys without it) is **checked now**, while the app
 * boots, so a typo in `MAIL_MAILER` or a production mailer without TLS stops `node strut serve`
 * instead of failing on the first password reset. The manager itself (and every transport) is
 * created on first use. A provider that bound its own `MailManagerToken` wins, and nothing is read.
 *
 * @module
 */

import type { Container } from '../core/container.ts'
import { ClockToken, LoggerToken } from '../core/tokens.ts'
import { mailConfigFromEnv, resolveMailConfig } from '../mail/config.ts'
import { type MailManager, MailManagerToken, MailQueueToken } from '../mail/contract.ts'
import { MailDriverRegistryToken } from '../mail/drivers.ts'
import { MailManagerImpl } from '../mail/manager.ts'
import type { ConfigRepository } from './config.ts'
import type { EnvSource } from './env.ts'

/**
 * What {@link bindMail} needs from the booting app.
 *
 * @example
 * bindMail(container, { config, env, environment: 'local', basePath, appUrl })
 */
export interface MailBinding {
  readonly config: ConfigRepository
  readonly env: EnvSource
  readonly environment: string
  readonly basePath: string
  readonly appUrl: string
}

/**
 * Check the mail config and bind the manager (unless a provider bound one).
 *
 * @example
 * bindMail(app.container, { config, env, environment, basePath, appUrl })
 */
export function bindMail(container: Container, binding: MailBinding): void {
  if (container.has(MailManagerToken)) return
  const registry = container.make(MailDriverRegistryToken)
  registry.seal()
  const raw = binding.config.has('mail')
    ? binding.config.get('mail')
    : mailConfigFromEnv(binding.env)
  const config = resolveMailConfig(raw, {
    environment: binding.environment,
    basePath: binding.basePath,
    appUrl: binding.appUrl,
    drivers: registry.factories,
  })
  container.singleton(
    MailManagerToken,
    (): MailManager =>
      new MailManagerImpl({
        config,
        drivers: registry.factories,
        basePath: binding.basePath,
        environment: binding.environment,
        logger: container.make(LoggerToken),
        clock: container.make(ClockToken),
        queue: () => (container.has(MailQueueToken) ? container.make(MailQueueToken) : undefined),
      }),
    { dispose: (manager) => manager.close() },
  )
}
