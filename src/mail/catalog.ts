/**
 * The client-facing problem codes of mail (RFC-0003), lowercase `snake_case` (CONSISTENCY #68).
 *
 * A client never learns *why* a mail failed (an address, a server name or a server reply can be
 * personal data or infrastructure detail), only that it could not be sent. The developer gets the
 * reason and a hint on the error object itself and in the logs (`MailError`).
 *
 * - `mail_invalid_message` (500): the message the app built is invalid (a bad address, a header
 *   injection attempt, a missing variable, a size limit). Retrying the same message can't help.
 * - `mail_transport_failed` (503): the mail server could not be reached or refused the message.
 *   A later retry may succeed.
 *
 * @module
 */
import type { ErrorDefinition } from '../core/errors/registry.ts'

/**
 * The mail problem codes with their status and default title.
 *
 * @example
 * for (const definition of MAIL_ERRORS) registry.register(definition)
 */
export const MAIL_ERRORS: readonly ErrorDefinition[] = Object.freeze([
  Object.freeze({
    code: 'mail_invalid_message',
    status: 500,
    title: 'Mail could not be sent',
    owner: '@strutvane/framework',
  }),
  Object.freeze({
    code: 'mail_transport_failed',
    status: 503,
    title: 'Mail could not be sent',
    owner: '@strutvane/framework',
  }),
])

/**
 * English title and detail for {@link MAIL_ERRORS}.
 *
 * @example
 * MAIL_MESSAGES_EN['errors.mail_transport_failed.detail']
 */
export const MAIL_MESSAGES_EN: Readonly<Record<string, string>> = Object.freeze({
  'errors.mail_invalid_message.title': 'Mail could not be sent',
  'errors.mail_invalid_message.detail': 'The message could not be sent.',
  'errors.mail_transport_failed.title': 'Mail could not be sent',
  'errors.mail_transport_failed.detail':
    'The message could not be sent right now. Please try again in a moment.',
})
