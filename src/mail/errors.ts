/**
 * `MailError`: every failure of building or sending a mail.
 *
 * **Why a `StrutvaneError` and not a `BootError`?** A mail usually fails while a request or a job
 * runs, not at boot, and an uncaught one must render as a proper problem response (500 or 503 with
 * catalog wording, RFC-0003), never with internals. The developer still gets what a `BootError`
 * gives: a `reason`, and a `hint` that says how to fix it (both in the log record, never sent to a
 * client).
 *
 * **What is never in a `MailError`:** addresses, names, subjects, bodies, credentials or the
 * server's reply to `AUTH`. Params hold field names (`to[1]`, `subject`), counts and SMTP reply
 * codes only, because errors are logged and logs must not hold personal data or secrets.
 *
 * @module
 */
import { StrutvaneError } from '../core/errors/errors.ts'

/**
 * Why a message is invalid (`mail_invalid_message`).
 *
 * @example
 * const reason: MailMessageProblem = 'header_injection'
 */
export type MailMessageProblem =
  | 'invalid_address'
  | 'header_injection'
  | 'invalid_header'
  | 'missing_from'
  | 'missing_subject'
  | 'no_recipients'
  | 'no_content'
  | 'too_large'
  | 'too_many_attachments'
  | 'too_many_recipients'
  | 'template'
  | 'attachment'

/**
 * Why sending failed (`mail_transport_failed`).
 *
 * @example
 * const reason: MailTransportProblem = 'tls_required'
 */
export type MailTransportProblem =
  | 'connection'
  | 'timeout'
  | 'tls_required'
  | 'tls_failed'
  | 'auth_failed'
  | 'auth_unsupported'
  | 'rejected'
  | 'recipient_rejected'
  | 'protocol'
  | 'too_large'

/** Params a `MailError` may carry: primitives only, never personal data. */
export type MailErrorParams = Readonly<Record<string, string | number | boolean>>

/**
 * A mail could not be built (`mail_invalid_message`) or sent (`mail_transport_failed`).
 *
 * @example
 * try { await Mail.to(address).send(mail) } catch (error) {
 *   if (error instanceof MailError && error.retryable) await retryLater()
 * }
 */
export class MailError extends StrutvaneError {
  /** The specific problem, stable and grep-able (`header_injection`, `timeout`…). */
  readonly reason: MailMessageProblem | MailTransportProblem
  /** How to fix it, for the developer (logs, CLI). Never sent to a client. */
  readonly hint: string
  /** Whether sending the same message again later may succeed. */
  readonly retryable: boolean

  constructor(
    code: 'mail_invalid_message' | 'mail_transport_failed',
    reason: MailMessageProblem | MailTransportProblem,
    hint: string,
    options: {
      readonly params?: MailErrorParams
      readonly cause?: unknown
      /** Default: `true` for `connection` and `timeout` failures, else `false`. */
      readonly retryable?: boolean
    } = {},
  ) {
    super(code, {
      params: { reason, ...options.params },
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    })
    this.reason = reason
    this.hint = hint
    this.retryable =
      options.retryable ??
      (code === 'mail_transport_failed' && (reason === 'connection' || reason === 'timeout'))
  }

  /**
   * The code, reason and hint, ready to print (the CLI's `mail:test`).
   *
   * @example
   * error.describe() // 'mail_transport_failed (timeout)\n  → The server did not answer …'
   */
  describe(): string {
    const extra = Object.entries(this.params)
      .filter(([key]) => key !== 'reason')
      .map(([key, value]) => `${key}=${String(value)}`)
    return `${this.code} (${this.reason}${extra.length > 0 ? `; ${extra.join(', ')}` : ''})\n  → ${this.hint}`
  }
}

/**
 * A `mail_invalid_message` error.
 *
 * @example
 * throw invalidMessage('missing_subject', 'Return a subject from envelope().')
 */
export function invalidMessage(
  reason: MailMessageProblem,
  hint: string,
  params?: MailErrorParams,
): MailError {
  return new MailError('mail_invalid_message', reason, hint, params === undefined ? {} : { params })
}

/**
 * A `mail_transport_failed` error.
 *
 * @example
 * throw transportFailed('timeout', 'Check MAIL_HOST and MAIL_PORT.', { step: 'connect' })
 */
export function transportFailed(
  reason: MailTransportProblem,
  hint: string,
  params?: MailErrorParams,
  options: { readonly cause?: unknown; readonly retryable?: boolean } = {},
): MailError {
  return new MailError('mail_transport_failed', reason, hint, {
    ...(params === undefined ? {} : { params }),
    ...options,
  })
}

/**
 * Whether a value is a {@link MailError} (also across module copies, by name and shape).
 *
 * @example
 * if (isMailError(error)) out.error(error.describe())
 */
export function isMailError(value: unknown): value is MailError {
  return (
    value instanceof MailError ||
    (value instanceof Error &&
      value.name === 'MailError' &&
      typeof (value as { hint?: unknown }).hint === 'string' &&
      typeof (value as { reason?: unknown }).reason === 'string')
  )
}
