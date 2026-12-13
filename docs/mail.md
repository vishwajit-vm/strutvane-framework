# Mail

> Part of the [`@strutvane/framework` reference](../README.md#documentation). Notifications are in [notifications.md](notifications.md). On the docs site: [Mail](https://strutvane-docs.vercel.app/docs/latest/mail/).

Laravel's `Mail`, with no new dependency (the SMTP client uses Node's `net`/`tls`):

```ts
import { Mailable, type MailContent, type MailEnvelope } from '@strutvane/framework'
import { Mail } from '@strutvane/framework/facades'

export class WelcomeMail extends Mailable {
  readonly #name: string
  constructor(name: string) {
    super()
    this.#name = name
  }
  override envelope(): MailEnvelope {
    return { subject: `Welcome, ${this.#name}` }
  }
  override content(): MailContent {
    return { text: 'Hi {{ name }}', html: '<p>Hi {{ name }}</p>', with: { name: this.#name } }
  }
}

await Mail.to({ email: 'ada@example.com', name: 'Ada' }).send(new WelcomeMail('Ada'))
await Mail.mailer('smtp').raw('Disk almost full', { to: 'ops@example.com', subject: 'Alert' })
```

- **Config:** `config/mail.ts` (named mailers with `transport: 'smtp' | 'log' | 'array'`, `default`, `from`, `limits`), or, without the file, Laravel's keys: `MAIL_MAILER` (default `log`), `MAIL_URL`, `MAIL_SCHEME`, `MAIL_HOST`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD`, `MAIL_ENCRYPTION` (`tls` = STARTTLS required, `ssl` = implicit TLS, `none`), `MAIL_TIMEOUT`, `MAIL_EHLO_DOMAIN`, `MAIL_TLS_CA`, `MAIL_ALLOW_PLAINTEXT`, `MAIL_FROM_ADDRESS`, `MAIL_FROM_NAME`, `MAIL_LOG_BODIES`. The config is checked at boot.
- **Content:** `{{ name }}` / `{{ user.name }}` placeholders (HTML-escaped in `html`; no expressions, no prototype access, a missing value fails), or the `html` tag (`` html`<a href="${url}">${label}</a>` `` escapes what it interpolates). `Attachment.fromData()` / `Attachment.fromPath()`, with size limits.
- **Security:** a CR or LF in any header (subject, names, filenames, custom headers) is refused, never stripped; addresses are strict bare `local@domain` (names come as `{ address, name }`); Bcc is never written to the headers. TLS is required for a remote SMTP host outside the development environments (`local`, `development`, `testing`, `test`) and whenever credentials are set (opt out explicitly with `MAIL_ALLOW_PLAINTEXT=true`), certificates are always verified (`MAIL_TLS_CA` for a private CA), credentials are never logged, every step has a timeout, and one refused recipient fails the whole send. The `log` mailer always writes a summary (message id, size, recipient count, attachment types); the subject, addresses, attachment names and bodies only when `MAIL_LOG_BODIES` is on. Unset or empty, it is on in the development environments (`local`, `development`, `testing`, `test`) and off in every other one; `true`/`1` or `false`/`0` win in any environment.
- **Errors:** `MailError` with `mail_invalid_message` (500) or `mail_transport_failed` (503), a `reason`, a developer `hint` and `retryable`; clients only see "Mail could not be sent".
- **Tests:** `const mail = Mail.fake()` then `mail.assertSent(WelcomeMail, (sent) => sent.hasTo('ada@example.com'))`; messages are still built and validated.
- **`node strut mail:test you@example.com [--mailer=smtp]`** sends a test mail and prints where it went (never the password).
- **Queued mail:** `Mail.to(user).queue(mail)` hands the mailable to `MailQueueToken`. The framework queue doesn't bind it yet (a `Mailable` is a class instance, and the queue carries only plain JSON: a mailable registry is still to be designed), so without a provider's binding it fails with `mail_queue_not_configured`. To send mail from the queue today, use a queued notification with a `mail` channel, or send from a job. Add-on transports (SES, Postmark…) register with `app.make(MailDriverRegistryToken).extend('ses', factory)`.
