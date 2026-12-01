/**
 * The `Mail` facade: the current app's mail manager (`config/mail.ts`), Laravel's `Mail::`.
 *
 * @module
 */
import type { Recipients } from '../mail/address.ts'
import {
  type Mailer,
  type MailManager,
  MailManagerToken,
  type PendingMail,
  type RawMailOptions,
  type SentMessage,
} from '../mail/contract.ts'
import type { MailFake } from '../mail/fake.ts'
import type { Mailable } from '../mail/mailable.ts'
import { type FacadeBinding, resolveFacade } from './facade.ts'

const binding: FacadeBinding<MailManager> = {
  facade: 'Mail',
  token: MailManagerToken,
  provides: 'the mail manager',
  install:
    'The app binds the mail manager from config/mail.ts (or the MAIL_* keys) when it boots; bind your own with app.container.value(MailManagerToken, manager).',
}

/**
 * What the `Mail` facade offers: the default mailer's methods, `mailer(name)` and `fake()`.
 *
 * @example
 * const mail: MailFacade = Mail
 */
export interface MailFacade {
  /** Start a mail to these recipients (more with `cc()`/`bcc()`), then `send()` or `queue()`. */
  to(recipients: Recipients): PendingMail
  cc(recipients: Recipients): PendingMail
  bcc(recipients: Recipients): PendingMail
  /** Send a mailable to the recipients its `envelope()` names. */
  send(mailable: Mailable): Promise<SentMessage>
  /** Queue a mailable (needs a provider that binds `MailQueueToken`; see the README). */
  queue(mailable: Mailable): Promise<void>
  /** Send a plain-text mail. */
  raw(text: string, options: RawMailOptions): Promise<SentMessage>
  /** A mailer by name (the default when omitted). */
  mailer(name?: string): Mailer
  /** Record mails instead of sending them, for tests. */
  fake(): MailFake
}

/**
 * Send mail through the current app's mailers.
 *
 * @example
 * await Mail.to('ada@example.com').send(new WelcomeMail('Ada'))
 * await Mail.mailer('smtp').raw('Disk almost full', { to: 'ops@example.com', subject: 'Alert' })
 * const fake = Mail.fake()
 */
export const Mail: MailFacade = Object.freeze({
  to: (recipients: Recipients): PendingMail => resolveFacade(binding, 'to').to(recipients),
  cc: (recipients: Recipients): PendingMail => resolveFacade(binding, 'cc').cc(recipients),
  bcc: (recipients: Recipients): PendingMail => resolveFacade(binding, 'bcc').bcc(recipients),
  send: (mailable: Mailable): Promise<SentMessage> => resolveFacade(binding, 'send').send(mailable),
  queue: (mailable: Mailable): Promise<void> => resolveFacade(binding, 'queue').queue(mailable),
  raw: (text: string, options: RawMailOptions): Promise<SentMessage> =>
    resolveFacade(binding, 'raw').raw(text, options),
  mailer: (name?: string): Mailer => resolveFacade(binding, 'mailer').mailer(name),
  fake: (): MailFake => resolveFacade(binding, 'fake').fake(),
})
