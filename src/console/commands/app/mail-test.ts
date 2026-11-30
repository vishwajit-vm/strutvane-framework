/**
 * `node strut mail:test <to> [--mailer=smtp]`: send one small test mail through a mailer and say
 * where it went, so a developer can check `MAIL_*` settings without writing code.
 *
 * It prints the mailer's target (host, port, TLS policy, whether AUTH is used) but **never the
 * password or the URL**, and on failure the mail error's code, reason and hint (exit 1; a config
 * mistake exits 3 like every boot error).
 *
 * @module
 */
import { ConfigRepositoryToken } from '../../../foundation/config.ts'
import { MailManagerToken } from '../../../mail/contract.ts'
import { isMailError } from '../../../mail/errors.ts'
import { MailManagerImpl } from '../../../mail/manager.ts'
import type { AnyCommand } from '../../framework/command.ts'
import { EXIT } from '../../framework/exit-codes.ts'
import {
  type AppCommandDeps,
  BOOT_FLAGS,
  commandError,
  defineAppCommand,
  withBootedApp,
} from './support.ts'

/**
 * The `mail:test` command.
 *
 * @example
 * mailTestCommand(DEFAULT_APP_DEPS)
 */
export function mailTestCommand(deps: AppCommandDeps): AnyCommand {
  return defineAppCommand({
    name: 'mail:test',
    description: 'Send a test mail to check the mail settings',
    details:
      'Uses config/mail.ts (or the MAIL_* keys). Prints where the mail went, never the password.',
    requiresProject: false,
    args: { to: { required: true, description: 'Who gets the test mail' } },
    flags: {
      ...BOOT_FLAGS,
      mailer: {
        type: 'string',
        valueName: '<name>',
        description: 'The mailer (default: MAIL_MAILER)',
      },
    },
    examples: [
      'node strut mail:test you@example.com',
      'node strut mail:test you@example.com --mailer=smtp',
    ],
    async run(ctx) {
      const result = await withBootedApp(ctx, deps, async (app) => {
        const manager = app.make(MailManagerToken)
        const mailer = manager.mailer(ctx.flags.mailer)
        const target =
          manager instanceof MailManagerImpl ? manager.describe(mailer.name) : mailer.transportName
        ctx.out.info(`Sending a test mail through the "${mailer.name}" mailer (${target}).`)
        const name = app.make(ConfigRepositoryToken).string('app.name', 'Strutvane')
        try {
          return await mailer.raw(
            `This is a test mail from ${name}, sent by "node strut mail:test" through the "${mailer.name}" mailer.\n\nIf you can read it, the mail settings work.`,
            { to: ctx.args.to, subject: `${name}: test mail` },
          )
        } catch (error) {
          if (!isMailError(error)) throw error
          throw commandError(
            error.code,
            `The test mail was not sent: ${error.code} (${error.reason}).`,
            error.hint,
            error.code === 'mail_invalid_message' ? EXIT.USAGE : EXIT.FAILURE,
          )
        }
      })
      const secure = result.secure === undefined ? '' : result.secure ? ' over TLS' : ' without TLS'
      ctx.out.success(`Sent ${result.messageId} with the ${result.transport} transport${secure}.`)
      if (result.transport === 'log') ctx.out.info('The log mailer writes the mail to the app log.')
      if (result.transport === 'array') ctx.out.info('The array mailer keeps mail in memory only.')
      return {
        data: {
          mailer: result.mailer,
          transport: result.transport,
          messageId: result.messageId,
          ...(result.secure === undefined ? {} : { secure: result.secure }),
        },
      }
    },
  })
}
