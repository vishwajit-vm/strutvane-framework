/**
 * Real SMTP against Mailpit (throwaway containers, `test/helpers/mail-server.ts`): delivery with
 * attachments as a client sees it, AUTH, the server's SIZE limit, STARTTLS and implicit TLS with
 * real certificate checks, the TLS-required refusals, and header injection sending nothing.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { Attachment } from '../../src/mail/attachment.ts'
import { type SmtpSettings, smtpSettings } from '../../src/mail/smtp/settings.ts'
import { SmtpTransport } from '../../src/mail/smtp/transport.ts'
import type { MailpitServer } from '../helpers/mail-server.ts'
import {
  fetchCertificate,
  mailpitFor,
  mailpitPart,
  mailpitRaw,
  outgoing,
  rejection,
  uniqueAddress,
} from './helpers.ts'

const info = inject('mailpit')
const skipped = 'skipped' in info ? info.skipped : undefined
const servers = 'skipped' in info ? undefined : info

function server(kind: 'plain' | 'starttls' | 'smtps'): MailpitServer {
  if (servers === undefined) throw new Error(`Mailpit is not available: ${skipped}`)
  return servers[kind]
}

let folder = ''
/** One CA file per TLS server: both certificates name "localhost", and OpenSSL looks issuers up by name. */
let caStarttls = ''
let caSmtps = ''

/** Settings for one server, as config/mail.ts would give them. */
function settingsFor(
  kind: 'plain' | 'starttls' | 'smtps',
  entry: Record<string, unknown> = {},
  environment = 'testing',
): SmtpSettings {
  return smtpSettings(
    { transport: 'smtp', host: '127.0.0.1', port: server(kind).smtpPort, timeout: 10, ...entry },
    { mailer: 'smtp', environment, basePath: folder, appUrl: 'http://localhost' },
  )
}

/** Wait until Mailpit has stored the mail (it stores asynchronously after 250). */
async function delivered(api: string, address: string, field: 'to' | 'bcc' = 'to') {
  for (let attempt = 0; attempt < 50; attempt++) {
    const messages = await mailpitFor(api, address, field)
    if (messages.length > 0) return messages
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return mailpitFor(api, address, field)
}

describe.skipIf(skipped !== undefined)(
  `SMTP against Mailpit${skipped === undefined ? '' : ` (skipped: ${skipped})`}`,
  () => {
    beforeAll(async () => {
      folder = mkdtempSync(join(tmpdir(), 'sv-mailpit-'))
      caStarttls = join(folder, 'starttls-ca.pem')
      caSmtps = join(folder, 'smtps-ca.pem')
      // Each TLS server has its own self-signed certificate for "localhost"; trust it explicitly.
      writeFileSync(caStarttls, await fetchCertificate(server('starttls').smtpPort, false))
      writeFileSync(caSmtps, await fetchCertificate(server('smtps').smtpPort, true))
    })

    afterAll(() => {
      if (folder !== '') rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
    })

    it('delivers text, HTML, Unicode headers and attachments exactly; Bcc only in the envelope', async () => {
      const to = uniqueAddress()
      const hidden = uniqueAddress('bcc')
      const binary = new Uint8Array(70_000).map((_, index) => (index * 31) % 256)
      const mail = await outgoing({
        from: { address: 'shop@example.com', name: 'Grüße, Shop' },
        to: { address: to, name: 'Ada Lovelace' },
        cc: uniqueAddress('cc'),
        bcc: hidden,
        replyTo: 'help@example.com',
        subject: 'Your order ✓ #42 — thank you',
        text: 'Hello Ada,\n.a line starting with a dot\nTotal: 12 €',
        html: '<p>Hello <b>Ada</b></p>',
        headers: { 'X-Campaign': 'orders' },
        attachments: [
          Attachment.fromData('id,total\n42,12\n', 'Bestellung für Ada.csv'),
          Attachment.fromData(binary, 'data.bin'),
        ],
      })
      const result = await new SmtpTransport(settingsFor('plain')).send(mail)
      expect(result.secure).toBe(false)
      expect(result.response).toMatch(/^250 /)
      const [stored] = await delivered(server('plain').api, to)
      expect(stored?.Subject).toBe('Your order ✓ #42 — thank you')
      expect(stored?.From).toEqual({ Name: 'Grüße, Shop', Address: 'shop@example.com' })
      expect(stored?.To).toEqual([{ Name: 'Ada Lovelace', Address: to }])
      expect(stored?.Text.replace(/\r\n/g, '\n')).toBe(
        'Hello Ada,\n.a line starting with a dot\nTotal: 12 €',
      )
      expect(stored?.HTML).toBe('<p>Hello <b>Ada</b></p>')
      expect(
        stored?.Attachments.map((entry) => [entry.FileName, entry.ContentType, entry.Size]),
      ).toEqual([
        ['Bestellung für Ada.csv', 'text/csv', 15],
        ['data.bin', 'application/octet-stream', 70_000],
      ])
      const id = stored?.ID ?? ''
      const bytes = await mailpitPart(server('plain').api, id, stored?.Attachments[1]?.PartID ?? '')
      expect(Buffer.from(bytes).equals(Buffer.from(binary))).toBe(true)
      const raw = await mailpitRaw(server('plain').api, id)
      expect(raw).toContain('X-Campaign: orders')
      // Mailpit adds its own Bcc header for display; what we put on the wire never names it.
      const sent = Buffer.from(mail.encoded.raw).toString('latin1')
      expect(sent).not.toMatch(/^bcc:/im)
      expect(sent).not.toContain(hidden)
      // The Bcc recipient still got it: through the envelope only.
      expect(await delivered(server('plain').api, hidden, 'bcc')).toHaveLength(1)
    })

    it('authenticates (PLAIN) on a loopback server', async () => {
      const to = uniqueAddress()
      await new SmtpTransport(
        settingsFor('plain', { username: 'mailer-user', password: 'p4ss' }),
      ).send(await outgoing({ to, subject: 'auth', text: 'x' }))
      expect((await delivered(server('plain').api, to))[0]?.Username).toBe('mailer-user')
    })

    it("honours the server's SIZE limit before sending anything", async () => {
      const to = uniqueAddress()
      const error = await rejection(
        new SmtpTransport(settingsFor('plain')).send(
          await outgoing({
            to,
            subject: 'too big',
            text: 'x',
            attachments: [Attachment.fromData(new Uint8Array(1_200_000), 'big.bin')],
          }),
        ),
      )
      expect(error.reason).toBe('too_large')
      expect(error.params).toMatchObject({ step: 'size' })
      expect(await mailpitFor(server('plain').api, to)).toHaveLength(0)
    })

    it('a header injection attempt fails before connecting and sends nothing', async () => {
      const to = uniqueAddress()
      const victim = uniqueAddress('victim')
      for (const draft of [
        { to, subject: `Hi\r\nBcc: ${victim}`, text: 'x' },
        { to: { address: to, name: `Ada\r\nBcc: ${victim}` }, subject: 'Hi', text: 'x' },
        { to: `${to}>\r\nRCPT TO:<${victim}`, subject: 'Hi', text: 'x' },
        { to, subject: 'Hi', text: 'x', headers: { 'X-A': `b\r\nBcc: ${victim}` } },
      ]) {
        const error = await rejection(outgoing(draft))
        expect(['header_injection', 'invalid_address']).toContain(error.reason)
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(await mailpitFor(server('plain').api, victim)).toHaveLength(0)
      expect(await mailpitFor(server('plain').api, to)).toHaveLength(0)
    })

    it('refuses to send in clear text when TLS is required and the server has no STARTTLS', async () => {
      const to = uniqueAddress()
      const error = await rejection(
        new SmtpTransport(settingsFor('plain', { encryption: 'tls' })).send(
          await outgoing({ to, subject: 'tls', text: 'x' }),
        ),
      )
      expect(error.reason).toBe('tls_required')
      expect(await mailpitFor(server('plain').api, to)).toHaveLength(0)
    })

    it('upgrades with STARTTLS, verifies the certificate, and authenticates over TLS', async () => {
      const to = uniqueAddress()
      const settings = settingsFor(
        'starttls',
        {
          host: 'localhost',
          tlsCa: caStarttls,
          encryption: 'tls',
          username: 'tls-user',
          password: 'p',
        },
        'production',
      )
      expect(settings.startTls).toBe('required')
      const result = await new SmtpTransport(settings).send(
        await outgoing({ to, subject: 'starttls', text: 'x' }),
      )
      expect(result.secure).toBe(true)
      expect((await delivered(server('starttls').api, to))[0]?.Username).toBe('tls-user')
    })

    it('uses STARTTLS when offered even if not required (opportunistic)', async () => {
      const to = uniqueAddress()
      const result = await new SmtpTransport(
        settingsFor('starttls', { host: 'localhost', tlsCa: caStarttls }),
      ).send(await outgoing({ to, subject: 'opportunistic', text: 'x' }))
      expect(result.secure).toBe(true)
    })

    it('never accepts an untrusted certificate or a host name it was not issued for', async () => {
      const untrusted = await rejection(
        new SmtpTransport(settingsFor('starttls', { host: 'localhost' })).send(
          await outgoing({ to: uniqueAddress(), subject: 'x', text: 'x' }),
        ),
      )
      expect(untrusted.reason).toBe('tls_failed')
      expect(untrusted.hint).toContain('MAIL_TLS_CA')
      // Trusted CA, but the certificate names "localhost", not 127.0.0.1. (Regression: STARTTLS once
      // checked the certificate against "localhost" whatever the host was.)
      const wrongName = await rejection(
        new SmtpTransport(settingsFor('starttls', { host: '127.0.0.1', tlsCa: caStarttls })).send(
          await outgoing({ to: uniqueAddress(), subject: 'x', text: 'x' }),
        ),
      )
      expect(wrongName.reason).toBe('tls_failed')
    })

    it('sends over implicit TLS (smtps), and fails closed when spoken to in clear text', async () => {
      const to = uniqueAddress()
      const result = await new SmtpTransport(
        settingsFor('smtps', { host: 'localhost', scheme: 'smtps', tlsCa: caSmtps }, 'production'),
      ).send(await outgoing({ to, subject: 'smtps', text: 'x' }))
      expect(result.secure).toBe(true)
      expect(await delivered(server('smtps').api, to)).toHaveLength(1)
      const clear = await rejection(
        new SmtpTransport(settingsFor('smtps', { timeout: 1 })).send(
          await outgoing({ to: uniqueAddress(), subject: 'x', text: 'x' }),
        ),
      )
      expect(['timeout', 'connection', 'protocol']).toContain(clear.reason)
    })
  },
)
