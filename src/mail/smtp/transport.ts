/**
 * The `smtp` transport: one connection per message, EHLO, STARTTLS, AUTH, MAIL/RCPT/DATA, QUIT.
 *
 * The order of the security decisions matters, so here it is in one place:
 * 1. connect (TLS straight away for `smtps`), read the `220` greeting;
 * 2. `EHLO` (or `HELO` for an old server, which then offers no extensions);
 * 3. `STARTTLS` when required, or when offered and not turned off; then `EHLO` again, because
 *    anything learnt before TLS can't be trusted;
 * 4. **if TLS is required and the connection isn't secure: stop here**, before any credential or
 *    address leaves the machine (`tls_required`);
 * 5. `AUTH PLAIN` (else `AUTH LOGIN`) when credentials are set; a failure reports the reply code
 *    only (servers sometimes echo the user name);
 * 6. the server's `SIZE` limit is checked before `MAIL FROM`;
 * 7. every `RCPT TO` must be accepted; one refusal fails the whole send (no silent partial
 *    delivery);
 * 8. `DATA`, the dot-stuffed message, then `QUIT` (best effort).
 *
 * There is no retry here: a retry belongs to the queue, which can make it idempotent.
 *
 * @module
 */
import type { MailTransport, OutgoingMail, TransportResult } from '../contract.ts'
import { type MailError, transportFailed } from '../errors.ts'
import { SmtpConnection, type SmtpReply } from './connection.ts'
import type { SmtpSettings } from './settings.ts'

/** Server extensions we use, from the `EHLO` reply. */
interface Extensions {
  readonly startTls: boolean
  readonly auth: readonly string[]
  /** `SIZE` limit in bytes; `undefined` without one (or `SIZE 0`). */
  readonly size: number | undefined
  /** Whether the server knows the SIZE extension at all (then MAIL FROM may carry SIZE=n). */
  readonly sizeExtension: boolean
}

const NO_EXTENSIONS: Extensions = Object.freeze({
  startTls: false,
  auth: [],
  size: undefined,
  sizeExtension: false,
})
const QUIT_TIMEOUT_MS = 2000

/**
 * The built-in SMTP transport.
 *
 * @example
 * const transport = new SmtpTransport(smtpSettings(entry, context))
 * await transport.send(outgoing)
 */
export class SmtpTransport implements MailTransport {
  readonly name = 'smtp'
  readonly #settings: SmtpSettings

  constructor(settings: SmtpSettings) {
    this.#settings = settings
  }

  /**
   * Deliver one message (see the module docs for the steps). Throws `mail_transport_failed`.
   *
   * @example
   * const result = await transport.send(outgoing) // { secure: true, response: '250 …' }
   */
  async send(mail: OutgoingMail): Promise<TransportResult> {
    const settings = this.#settings
    const connection = await SmtpConnection.open(settings)
    const deadline = setTimeout(() => {
      connection.destroy(
        transportFailed(
          'timeout',
          `Sending took longer than ${settings.totalTimeoutMs / 1000}s in total; the connection was closed.`,
          { step: 'send' },
        ),
      )
    }, settings.totalTimeoutMs)
    try {
      const response = await this.#converse(connection, mail)
      await quit(connection)
      return { response, secure: connection.secure }
    } finally {
      clearTimeout(deadline)
      connection.destroy()
    }
  }

  async #converse(connection: SmtpConnection, mail: OutgoingMail): Promise<string> {
    const settings = this.#settings
    expect(await connection.read('greeting'), [220], 'greeting')
    let extensions = await hello(connection, settings.localDomain)
    if (!connection.secure && settings.startTls !== 'never') {
      if (extensions.startTls) {
        expect(await connection.command('STARTTLS', 'starttls'), [220], 'starttls')
        await connection.upgrade()
        extensions = await hello(connection, settings.localDomain)
      } else if (settings.startTls === 'required' || settings.requireTls)
        throw tlsRequired('the server does not offer STARTTLS')
    }
    if (settings.requireTls && !connection.secure)
      throw tlsRequired('the connection is not encrypted')
    if (settings.username !== undefined)
      await authenticate(connection, extensions, settings.username, settings.password ?? '')
    const size = mail.encoded.raw.byteLength
    if (extensions.size !== undefined && size > extensions.size)
      throw transportFailed(
        'too_large',
        `The mail server accepts messages up to ${extensions.size} bytes; this one is ${size}. Send attachments as links.`,
        { step: 'size', size, limit: extensions.size },
      )
    const { from, recipients } = mail.encoded.envelope
    const sizeParam = extensions.sizeExtension ? ` SIZE=${size}` : ''
    expect(
      await connection.command(`MAIL FROM:<${from}>${sizeParam}`, 'mail_from'),
      [250],
      'mail_from',
    )
    for (const [index, recipient] of recipients.entries()) {
      const reply = await connection.command(`RCPT TO:<${recipient}>`, 'rcpt_to')
      if (reply.code !== 250 && reply.code !== 251)
        throw transportFailed(
          'recipient_rejected',
          `The mail server refused recipient #${index + 1} with ${reply.code}. Nothing was sent; check the address, or the server's relay rules for this sender.`,
          { step: 'rcpt_to', recipient: index, code: reply.code, reply: describeReply(reply) },
          { retryable: reply.code < 500 },
        )
    }
    expect(await connection.command('DATA', 'data'), [354], 'data')
    await connection.writeData(mail.encoded.raw)
    const accepted = await connection.read('data_end')
    expect(accepted, [250], 'data_end')
    return `${accepted.code} ${describeReply(accepted)}`.trim()
  }
}

async function hello(connection: SmtpConnection, localDomain: string): Promise<Extensions> {
  const reply = await connection.command(`EHLO ${localDomain}`, 'ehlo')
  if (reply.code === 250) return parseExtensions(reply)
  // An old server without ESMTP: HELO works, but there are no extensions (no STARTTLS, no AUTH).
  expect(await connection.command(`HELO ${localDomain}`, 'helo'), [250], 'helo')
  return NO_EXTENSIONS
}

/**
 * The extensions we use from an `EHLO` reply (the first line is the server's name).
 *
 * @example
 * parseExtensions({ code: 250, lines: ['mx', 'STARTTLS', 'AUTH PLAIN LOGIN', 'SIZE 1000'] })
 * // { startTls: true, auth: ['PLAIN', 'LOGIN'], size: 1000 }
 */
export function parseExtensions(reply: SmtpReply): Extensions {
  let startTls = false
  let auth: string[] = []
  let size: number | undefined
  let sizeExtension = false
  for (const line of reply.lines.slice(1)) {
    const [keyword = '', ...params] = line
      .trim()
      .toUpperCase()
      .split(/[\s=]+/)
    if (keyword === 'STARTTLS') startTls = true
    else if (keyword === 'AUTH') auth = [...new Set([...auth, ...params])]
    else if (keyword === 'SIZE') {
      sizeExtension = true
      const limit = Number(params[0] ?? '0')
      size = Number.isSafeInteger(limit) && limit > 0 ? limit : undefined
    }
  }
  return Object.freeze({ startTls, auth: Object.freeze(auth), size, sizeExtension })
}

async function authenticate(
  connection: SmtpConnection,
  extensions: Extensions,
  username: string,
  password: string,
): Promise<void> {
  const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64')
  if (extensions.auth.includes('PLAIN')) {
    authResult(await connection.command(`AUTH PLAIN ${b64(`\0${username}\0${password}`)}`, 'auth'))
    return
  }
  if (extensions.auth.includes('LOGIN')) {
    const challenge = await connection.command('AUTH LOGIN', 'auth')
    if (challenge.code !== 334) return authResult(challenge)
    const user = await connection.command(b64(username), 'auth')
    if (user.code !== 334) return authResult(user)
    authResult(await connection.command(b64(password), 'auth'))
    return
  }
  throw transportFailed(
    'auth_unsupported',
    extensions.auth.length === 0
      ? 'MAIL_USERNAME is set, but the mail server offers no AUTH here (many servers offer it only after STARTTLS). Remove the credentials or use TLS.'
      : `The mail server offers AUTH ${extensions.auth.join(' ')}, but only PLAIN and LOGIN are supported.`,
    { step: 'auth' },
  )
}

/** `235` is success; anything else fails with the reply code only (never the server's text). */
function authResult(reply: SmtpReply): void {
  if (reply.code === 235) return
  throw transportFailed(
    'auth_failed',
    `The mail server refused the credentials (${reply.code}). Check MAIL_USERNAME and MAIL_PASSWORD.`,
    { step: 'auth', code: reply.code },
    { retryable: reply.code >= 400 && reply.code < 500 },
  )
}

function expect(reply: SmtpReply, codes: readonly number[], step: string): void {
  if (codes.includes(reply.code)) return
  throw transportFailed(
    'rejected',
    `The mail server answered ${reply.code} at ${step}${reply.code >= 500 ? ' (a permanent refusal)' : ' (a temporary refusal; a later retry may work)'}.`,
    { step, code: reply.code, reply: describeReply(reply) },
    { retryable: reply.code >= 400 && reply.code < 500 },
  )
}

async function quit(connection: SmtpConnection): Promise<void> {
  try {
    await Promise.race([
      connection.command('QUIT', 'quit'),
      new Promise((resolve) => setTimeout(resolve, QUIT_TIMEOUT_MS).unref()),
    ])
  } catch {
    // The message was accepted already; a server that drops the connection on QUIT is fine.
  }
}

function tlsRequired(why: string): MailError {
  return transportFailed(
    'tls_required',
    `TLS is required for this mailer, but ${why}; nothing was sent. Use a server with STARTTLS or MAIL_SCHEME=smtps. Only on a trusted network path, opt out with MAIL_ALLOW_PLAINTEXT=true.`,
    { step: 'starttls' },
  )
}

/**
 * A server reply for logs: control characters removed, anything that looks like an address
 * masked (servers echo recipients), at most 200 characters.
 *
 * @example
 * describeReply({ code: 550, lines: ['5.1.1 <ada@example.com>: unknown user'] }) // '5.1.1 <[address]>: unknown user'
 */
export function describeReply(reply: SmtpReply): string {
  return (
    reply.lines
      .join(' ')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      .replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, '[address]')
      .slice(0, 200)
      .trim()
  )
}
