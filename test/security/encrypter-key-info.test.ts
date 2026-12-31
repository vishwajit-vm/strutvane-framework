/**
 * RFC-0042 K1: `Encrypter.decryptStringWithKeyInfo()`. `stale` is reported only for an
 * authenticated payload; every forged, tampered, truncated, wrong-purpose or unknown-key payload
 * throws the same `DecryptError` as `decryptString`.
 */
import { randomBytes } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { DecryptError } from '../../src/security/aead.ts'
import { Encrypter } from '../../src/security/encrypter.ts'
import { Keyring } from '../../src/security/keyring.ts'

const KEY_OLD = `base64:${randomBytes(32).toString('base64')}`
const KEY_NEW = `base64:${randomBytes(32).toString('base64')}`
const KEY_OTHER = `base64:${randomBytes(32).toString('base64')}`

const before = new Encrypter(Keyring.from(KEY_OLD))
const rotated = new Encrypter(Keyring.from(KEY_NEW, KEY_OLD))
const dropped = new Encrypter(Keyring.from(KEY_NEW))

function decryptError(run: () => unknown): void {
  expect(run).toThrow(DecryptError)
}

describe('decryptStringWithKeyInfo', () => {
  it('reports stale: false for the current key, true for a previous one', () => {
    const fresh = rotated.encryptString('hello', { purpose: 'webhook' })
    expect(rotated.decryptStringWithKeyInfo(fresh, { purpose: 'webhook' })).toEqual({
      value: 'hello',
      stale: false,
    })
    const old = before.encryptString('hello', { purpose: 'webhook' })
    expect(rotated.decryptStringWithKeyInfo(old, { purpose: 'webhook' })).toEqual({
      value: 'hello',
      stale: true,
    })
    // Re-sealing makes it current.
    const resealed = rotated.encryptString('hello', { purpose: 'webhook' })
    expect(rotated.decryptStringWithKeyInfo(resealed, { purpose: 'webhook' }).stale).toBe(false)
  })

  it('opens exactly what decryptString opens', () => {
    fc.assert(
      fc.property(fc.string(), fc.boolean(), (text, useOld) => {
        const payload = (useOld ? before : rotated).encryptString(text)
        const info = rotated.decryptStringWithKeyInfo(payload)
        expect(info.value).toBe(rotated.decryptString(payload))
        expect(info.stale).toBe(useOld)
      }),
    )
  })

  it('throws DecryptError for a tampered, truncated or forged payload, never a flag', () => {
    const old = before.encryptString('secret')
    const [prefix, keyId, body] = old.split('.')
    const bytes = Buffer.from(body ?? '', 'base64url')
    for (const index of [0, 13, bytes.length - 1]) {
      const flipped = Buffer.from(bytes)
      flipped[index] = (flipped[index] ?? 0) ^ 0x01
      decryptError(() =>
        rotated.decryptStringWithKeyInfo(`${prefix}.${keyId}.${flipped.toString('base64url')}`),
      )
    }
    decryptError(() => rotated.decryptStringWithKeyInfo(old.slice(0, -4)))
    // A string with a previous key's id but made with another key: the id alone says "stale",
    // the payload is still refused.
    const forged = new Encrypter(Keyring.from(KEY_OTHER)).encryptString('x').split('.')
    decryptError(() => rotated.decryptStringWithKeyInfo(`sv1.${keyId}.${forged[2] ?? ''}`))
    for (const malformed of [
      '',
      'sv1',
      'sv1.a',
      `sv1.${keyId}.!!`,
      `sv2.${keyId}.${body}`,
      `${old}.x`,
    ])
      decryptError(() => rotated.decryptStringWithKeyInfo(malformed))
  })

  it('throws for the wrong purpose and for a key no longer in APP_PREVIOUS_KEYS', () => {
    const old = before.encryptString('secret', { purpose: 'webhook' })
    decryptError(() => rotated.decryptStringWithKeyInfo(old, { purpose: 'cookie' }))
    decryptError(() => dropped.decryptStringWithKeyInfo(old, { purpose: 'webhook' }))
    decryptError(() => dropped.decryptString(old, { purpose: 'webhook' }))
  })
})
