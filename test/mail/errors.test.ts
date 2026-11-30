/**
 * `MailError`: codes registered with catalog wording, a developer description, retryability, and
 * recognition across module copies.
 */
import { describe, expect, it } from 'vitest'
import { createErrorRegistry } from '../../src/core/index.ts'
import { MAIL_ERRORS, MAIL_MESSAGES_EN } from '../../src/mail/catalog.ts'
import { invalidMessage, isMailError, MailError, transportFailed } from '../../src/mail/errors.ts'
import { APPLICATION_ERRORS, APPLICATION_MESSAGES_EN } from '../../src/messages.ts'

describe('MailError', () => {
  it('describes itself with the code, reason, params and hint', () => {
    const error = transportFailed('timeout', 'Raise MAIL_TIMEOUT.', { step: 'data' })
    expect(error).toBeInstanceOf(MailError)
    expect(error.name).toBe('MailError')
    expect(error.describe()).toBe(
      'mail_transport_failed (timeout; step=data)\n  → Raise MAIL_TIMEOUT.',
    )
    expect(invalidMessage('no_content', 'Add a body.').describe()).toBe(
      'mail_invalid_message (no_content)\n  → Add a body.',
    )
  })

  it('knows what a retry can fix', () => {
    expect(transportFailed('connection', 'h').retryable).toBe(true)
    expect(transportFailed('timeout', 'h').retryable).toBe(true)
    expect(transportFailed('tls_required', 'h').retryable).toBe(false)
    expect(transportFailed('rejected', 'h', {}, { retryable: true }).retryable).toBe(true)
    expect(invalidMessage('too_large', 'h').retryable).toBe(false)
    const cause = new Error('socket')
    expect(transportFailed('connection', 'h', {}, { cause }).cause).toBe(cause)
  })

  it('is recognised across module copies by name and shape', () => {
    expect(isMailError(invalidMessage('template', 'h'))).toBe(true)
    const copy = Object.assign(new Error('x'), { name: 'MailError', hint: 'h', reason: 'timeout' })
    expect(isMailError(copy)).toBe(true)
    expect(isMailError(Object.assign(new Error('x'), { name: 'MailError' }))).toBe(false)
    expect(isMailError('MailError')).toBe(false)
  })

  it('registers both codes with English wording that reveals nothing', () => {
    expect(MAIL_ERRORS.map((entry) => [entry.code, entry.status])).toEqual([
      ['mail_invalid_message', 500],
      ['mail_transport_failed', 503],
    ])
    expect(APPLICATION_ERRORS).toEqual(expect.arrayContaining([...MAIL_ERRORS]))
    expect(APPLICATION_MESSAGES_EN.messages).toMatchObject(MAIL_MESSAGES_EN)
    const registry = createErrorRegistry()
    for (const definition of MAIL_ERRORS) registry.register(definition)
    expect(registry.get('mail_transport_failed')?.status).toBe(503)
  })
})
