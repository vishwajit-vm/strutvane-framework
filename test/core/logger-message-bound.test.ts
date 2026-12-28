/**
 * Core's fallback logger bounds the message it redacts: an enormous message is redacted over a
 * bounded window, then cut to `MAX_MESSAGE_LENGTH` with a note, so the record stays small and the
 * redaction cost stays flat however long the input is.
 */
import { describe, expect, test } from 'vitest'
import { createLogger } from '../../src/core/index.ts'
import { MAX_MESSAGE_LENGTH } from '../../src/core/logger/logger.ts'

// Built at run time so no scanner mistakes the fixture for a real credential.
const PASSWORD = ['hunter', '2-db-pass'].join('')

function logOnce(msg: string): { readonly msg: string; readonly ms: number } {
  const lines: string[] = []
  const log = createLogger({ sink: (line) => void lines.push(line) })
  const started = performance.now()
  log.info(msg)
  const ms = performance.now() - started
  expect(lines).toHaveLength(1)
  const record = JSON.parse(lines[0] ?? '{}') as { msg?: unknown }
  expect(typeof record.msg).toBe('string')
  return { msg: String(record.msg), ms }
}

describe('core logger: bounded message', () => {
  test('a short message is kept whole', () => {
    expect(logOnce('server started').msg).toBe('server started')
  })

  test('a very long message is cut, with a note naming how much was dropped', () => {
    const { msg } = logOnce('a'.repeat(MAX_MESSAGE_LENGTH + 1_000))
    expect(msg.startsWith('a'.repeat(MAX_MESSAGE_LENGTH))).toBe(true)
    expect(msg).toContain('[truncated 1000 chars]')
  })

  test('a 10 MB message is written as one bounded line, quickly', () => {
    // Hostile shapes for the secret patterns: long runs with no end marker.
    for (const filler of ['a', ':', '-', '@', 'eyJ', 'eyJabcd.']) {
      const { msg, ms } = logOnce(filler.repeat(Math.ceil((10 * 1024 * 1024) / filler.length)))
      expect(msg.length).toBeLessThan(MAX_MESSAGE_LENGTH + 64)
      // Generous bound for a loaded CI runner; unbounded, this input reads all 10 MB.
      expect(ms).toBeLessThan(2_000)
    }
  })

  test('a secret that crosses the cut is redacted before the cut, never half-written', () => {
    const prefix = 'x'.repeat(MAX_MESSAGE_LENGTH - 20)
    const { msg } = logOnce(`${prefix} postgres://app:${PASSWORD}@db:5432/x and more`)
    expect(msg).not.toContain(PASSWORD)
    expect(msg).not.toContain(PASSWORD.slice(0, 6))
  })
})
