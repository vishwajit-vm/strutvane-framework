/**
 * The SMTP transport against a scripted in-process server: the conversation on the wire, and
 * every failure a real server rarely produces on demand (silence, hostile replies, STARTTLS
 * injection, refusals), each failing closed with the right reason and nothing leaked.
 */
import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { MAX_REPLY_LINE, MAX_REPLY_LINES, SmtpConnection } from '../../src/mail/smtp/connection.ts'
import type { SmtpSettings } from '../../src/mail/smtp/settings.ts'
import { describeReply, parseExtensions, SmtpTransport } from '../../src/mail/smtp/transport.ts'
import { outgoing, rejection, ScriptedServer, standardAnswers } from './helpers.ts'

const servers: ScriptedServer[] = []
const raw: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()))
  await Promise.all(raw.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

async function serve(
  ...args: ConstructorParameters<typeof ScriptedServer>
): Promise<ScriptedServer> {
  const server = await new ScriptedServer(...args).start()
  servers.push(server)
  return server
}

function settings(port: number, extra: Partial<SmtpSettings> = {}): SmtpSettings {
  return {
    host: '127.0.0.1',
    port,
    implicitTls: false,
    startTls: 'opportunistic',
    requireTls: false,
    localDomain: 'app.example.com',
    connectTimeoutMs: 2000,
    commandTimeoutMs: 2000,
    totalTimeoutMs: 10_000,
    ...extra,
  }
}

const mail = () =>
  outgoing({
    to: ['a@example.com', 'b@example.com'],
    bcc: 'hidden@example.com',
    subject: 'Scripted',
    text: '.starts with a dot\nline two\n.\nend',
  })

describe('SMTP transport (scripted server)', () => {
  it('speaks EHLO, MAIL FROM with SIZE, one RCPT per recipient, dot-stuffed DATA, QUIT', async () => {
    const server = await serve(standardAnswers(['SIZE 10485760', '8BITMIME']))
    const message = await mail()
    const result = await new SmtpTransport(settings(server.port)).send(message)
    expect(result).toEqual({ response: '250 2.0.0 queued as SCRIPTED', secure: false })
    expect(server.lines).toEqual([
      'EHLO app.example.com',
      `MAIL FROM:<sender@example.com> SIZE=${message.encoded.raw.byteLength}`,
      'RCPT TO:<a@example.com>',
      'RCPT TO:<b@example.com>',
      'RCPT TO:<hidden@example.com>',
      'DATA',
      'QUIT',
    ])
    const body = server.bodies[0] ?? ''
    // The encoder already turns a leading "." into =2E; the transport dot-stuffs on top of that.
    expect(body).toContain('=2Estarts with a dot\r\n')
    expect(body).not.toMatch(/(^|\r\n)\.(?!\.)/)
    // Bcc must never reach the message itself: no Bcc header and no hidden address in the
    // data. Checking the bare letters "bcc" was flaky, because a random Message-ID or MIME
    // boundary (hex) can contain them by chance.
    expect(body).not.toMatch(/(^|\r\n)bcc:/i)
    expect(body).not.toContain('hidden@example.com')
  })

  it('omits SIZE= when the server does not know the extension, and falls back to HELO', async () => {
    const server = await serve(
      standardAnswers([], (line, socket) => {
        if (!line.startsWith('EHLO')) return false
        socket.write('500 what is EHLO\r\n')
        return true
      }),
    )
    await new SmtpTransport(settings(server.port)).send(await mail())
    expect(server.lines.slice(0, 3)).toEqual([
      'EHLO app.example.com',
      'HELO app.example.com',
      'MAIL FROM:<sender@example.com>',
    ])
  })

  it('accepts multi-line greetings and a bare reply code', async () => {
    const server = await serve(
      standardAnswers([], (line, socket) => {
        if (line !== 'DATA') return false
        socket.write('354\r\n')
        return true
      }),
      '220-scripted\r\n220-more\r\n220 ready\r\n',
    )
    await expect(
      new SmtpTransport(settings(server.port)).send(await mail()),
    ).resolves.toMatchObject({
      secure: false,
    })
  })

  it('refuses to send when TLS is required and the server offers no STARTTLS', async () => {
    for (const extra of [{ requireTls: true }, { startTls: 'required' as const }]) {
      const server = await serve(standardAnswers())
      const error = await rejection(
        new SmtpTransport(settings(server.port, extra)).send(await mail()),
      )
      expect(error.reason).toBe('tls_required')
      expect(server.lines).toEqual(['EHLO app.example.com'])
    }
  })

  it('refuses when TLS is required and STARTTLS is turned off (never sends MAIL FROM)', async () => {
    const server = await serve(standardAnswers(['STARTTLS']))
    const error = await rejection(
      new SmtpTransport(settings(server.port, { startTls: 'never', requireTls: true })).send(
        await mail(),
      ),
    )
    expect(error.reason).toBe('tls_required')
    expect(server.lines.some((line) => line.startsWith('MAIL'))).toBe(false)
  })

  it('refuses data sent ahead of the TLS handshake (STARTTLS injection)', async () => {
    const server = await serve(
      standardAnswers(['STARTTLS'], (line, socket) => {
        if (line !== 'STARTTLS') return false
        socket.write('220 go ahead\r\n250 injected before TLS\r\n')
        return true
      }),
    )
    const error = await rejection(new SmtpTransport(settings(server.port)).send(await mail()))
    expect(error.reason).toBe('tls_failed')
    expect(error.hint).toContain('before the TLS handshake')
    expect(server.lines).toEqual(['EHLO app.example.com', 'STARTTLS'])
  })

  it('fails a STARTTLS handshake with a server that does not speak TLS', async () => {
    const server = await serve(
      standardAnswers(['STARTTLS'], (line, socket) => {
        if (line !== 'STARTTLS') return false
        socket.write('220 go ahead\r\n')
        // Then answer the ClientHello with garbage instead of a ServerHello.
        socket.once('data', () => socket.write('this is not TLS\r\n'))
        return true
      }),
    )
    const error = await rejection(new SmtpTransport(settings(server.port)).send(await mail()))
    expect(['tls_failed', 'connection']).toContain(error.reason)
    expect(server.lines.some((line) => line.startsWith('MAIL'))).toBe(false)
  })

  it('uses AUTH PLAIN, else LOGIN, and reports a refusal by code only', async () => {
    const plain = await serve(
      standardAnswers(['AUTH LOGIN PLAIN'], (line, socket) => {
        if (!line.startsWith('AUTH')) return false
        socket.write('235 ok\r\n')
        return true
      }),
    )
    await new SmtpTransport(settings(plain.port, { username: 'user', password: 'pass' })).send(
      await mail(),
    )
    expect(plain.lines[1]).toBe(`AUTH PLAIN ${Buffer.from('\0user\0pass').toString('base64')}`)

    const login = await serve(
      standardAnswers(['AUTH=LOGIN'], (line, socket) => {
        if (line === 'AUTH LOGIN' || line === Buffer.from('user').toString('base64')) {
          socket.write('334 VXNlcm5hbWU6\r\n')
          return true
        }
        if (line === Buffer.from('pass').toString('base64')) {
          socket.write('235 ok\r\n')
          return true
        }
        return false
      }),
    )
    await new SmtpTransport(settings(login.port, { username: 'user', password: 'pass' })).send(
      await mail(),
    )
    expect(login.lines.slice(1, 4)).toEqual(['AUTH LOGIN', 'dXNlcg==', 'cGFzcw=='])

    const refused = await serve(
      standardAnswers(['AUTH PLAIN'], (line, socket) => {
        if (!line.startsWith('AUTH')) return false
        socket.write('535 5.7.8 user secret-user@example.com: bad password hunter2\r\n')
        return true
      }),
    )
    const error = await rejection(
      new SmtpTransport(
        settings(refused.port, { username: 'secret-user', password: 'hunter2' }),
      ).send(await mail()),
    )
    expect(error.reason).toBe('auth_failed')
    expect(error.retryable).toBe(false)
    expect(error.params).toEqual({ reason: 'auth_failed', step: 'auth', code: 535 })
    expect(`${error.message} ${error.hint}`).not.toMatch(/secret-user|hunter2/)
  })

  it('stops LOGIN at the first unexpected answer', async () => {
    const server = await serve(
      standardAnswers(['AUTH LOGIN'], (line, socket) => {
        if (line !== 'AUTH LOGIN') return false
        socket.write('454 4.7.0 try later\r\n')
        return true
      }),
    )
    const error = await rejection(
      new SmtpTransport(settings(server.port, { username: 'u', password: 'p' })).send(await mail()),
    )
    expect(error.reason).toBe('auth_failed')
    expect(error.retryable).toBe(true)
    const second = await serve(
      standardAnswers(['AUTH LOGIN'], (line, socket) => {
        if (line === 'AUTH LOGIN') socket.write('334 VXNlcm5hbWU6\r\n')
        else if (line === 'dQ==') socket.write('535 no such user\r\n')
        else return false
        return true
      }),
    )
    expect(
      (
        await rejection(
          new SmtpTransport(settings(second.port, { username: 'u', password: 'p' })).send(
            await mail(),
          ),
        )
      ).reason,
    ).toBe('auth_failed')
  })

  it('refuses credentials when the server offers no usable AUTH', async () => {
    for (const extensions of [[], ['AUTH CRAM-MD5 XOAUTH2']]) {
      const server = await serve(standardAnswers(extensions))
      const error = await rejection(
        new SmtpTransport(settings(server.port, { username: 'u', password: 'p' })).send(
          await mail(),
        ),
      )
      expect(error.reason).toBe('auth_unsupported')
      expect(server.lines.some((line) => line.startsWith('MAIL'))).toBe(false)
    }
  })

  it('checks the server SIZE limit before MAIL FROM', async () => {
    const server = await serve(standardAnswers(['SIZE 100']))
    const error = await rejection(new SmtpTransport(settings(server.port)).send(await mail()))
    expect(error.reason).toBe('too_large')
    expect(error.params).toMatchObject({ limit: 100 })
    expect(server.lines).toEqual(['EHLO app.example.com'])
  })

  it('fails the whole send when any recipient is refused (no partial delivery)', async () => {
    const server = await serve(
      standardAnswers([], (line, socket) => {
        if (line !== 'RCPT TO:<b@example.com>') return false
        socket.write('550 5.1.1 <b@example.com>: user unknown\r\n')
        return true
      }),
    )
    const error = await rejection(new SmtpTransport(settings(server.port)).send(await mail()))
    expect(error.reason).toBe('recipient_rejected')
    expect(error.params).toMatchObject({
      recipient: 1,
      code: 550,
      reply: '5.1.1 <[address]>: user unknown',
    })
    expect(error.retryable).toBe(false)
    expect(server.lines).not.toContain('DATA')
  })

  it('marks temporary refusals retryable and permanent ones not', async () => {
    for (const [code, retryable] of [
      [451, true],
      [554, false],
    ] as const) {
      const server = await serve(
        standardAnswers([], (line, socket) => {
          if (!line.startsWith('MAIL')) return false
          socket.write(`${code} refused\r\n`)
          return true
        }),
      )
      const error = await rejection(new SmtpTransport(settings(server.port)).send(await mail()))
      expect(error.reason).toBe('rejected')
      expect(error.retryable).toBe(retryable)
      expect(error.params).toMatchObject({ step: 'mail_from', code })
    }
  })

  it('reports a greeting refusal, then the server closing', async () => {
    const server = await serve(standardAnswers(), '554 go away\r\n')
    expect(
      (await rejection(new SmtpTransport(settings(server.port)).send(await mail()))).reason,
    ).toBe('rejected')
    const closing = await serve(
      standardAnswers([], (line, socket) => {
        if (!line.startsWith('MAIL')) return false
        socket.destroy()
        return true
      }),
    )
    expect(
      (await rejection(new SmtpTransport(settings(closing.port)).send(await mail()))).reason,
    ).toBe('connection')
  })

  it('times out a silent server: greeting, command and the whole send', async () => {
    const silent = await serve(() => undefined, null)
    const greeting = await rejection(
      new SmtpTransport(settings(silent.port, { commandTimeoutMs: 200 })).send(await mail()),
    )
    expect(greeting.reason).toBe('timeout')
    expect(greeting.params).toMatchObject({ step: 'greeting' })
    expect(greeting.retryable).toBe(true)

    const stalls = await serve(standardAnswers([], (line) => line === 'DATA'))
    const data = await rejection(
      new SmtpTransport(settings(stalls.port, { commandTimeoutMs: 200 })).send(await mail()),
    )
    expect(data.params).toMatchObject({ reason: 'timeout', step: 'data' })

    // Each step answers just in time, but the whole conversation takes too long.
    const slow = await serve((line, socket) => {
      setTimeout(() => standardAnswers()(line, socket), 120)
    })
    const total = await rejection(
      new SmtpTransport(settings(slow.port, { commandTimeoutMs: 1000, totalTimeoutMs: 300 })).send(
        await mail(),
      ),
    )
    expect(total.params).toMatchObject({ reason: 'timeout', step: 'send' })
  })

  it('times out connecting, and reports a refused connection', async () => {
    // A listening server that never accepts in time: a backlog of 0 and a full queue is not
    // portable, so connect to a port nothing listens on for "refused" and to a blackhole address
    // for the timeout.
    const free = createServer()
    await new Promise<void>((resolve) => free.listen(0, '127.0.0.1', resolve))
    const address = free.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    await new Promise((resolve) => free.close(resolve))
    const refused = await rejection(new SmtpTransport(settings(port)).send(await mail()))
    expect(refused.reason).toBe('connection')
    expect(refused.params).toMatchObject({ step: 'connect', error: 'ECONNREFUSED' })
    expect(refused.hint).toContain('MAIL_HOST')

    const blackhole = await rejection(
      new SmtpTransport(settings(25, { host: '10.255.255.1', connectTimeoutMs: 150 })).send(
        await mail(),
      ),
    )
    expect(['timeout', 'connection']).toContain(blackhole.reason)
  })

  it('refuses over-long reply lines and replies with too many lines', async () => {
    const long = await serve(standardAnswers(), `220 ${'x'.repeat(MAX_REPLY_LINE + 10)}\r\n`)
    expect(
      (await rejection(new SmtpTransport(settings(long.port)).send(await mail()))).reason,
    ).toBe('protocol')

    const endless = await serve(standardAnswers(), `220 ${'y'.repeat(MAX_REPLY_LINE + 10)}`)
    expect(
      (await rejection(new SmtpTransport(settings(endless.port)).send(await mail()))).reason,
    ).toBe('protocol')

    const many = await serve(
      standardAnswers(),
      `${'220-x\r\n'.repeat(MAX_REPLY_LINES + 1)}220 x\r\n`,
    )
    expect(
      (await rejection(new SmtpTransport(settings(many.port)).send(await mail()))).reason,
    ).toBe('protocol')

    const garbage = await serve(standardAnswers(), 'hello there\r\n')
    expect(
      (await rejection(new SmtpTransport(settings(garbage.port)).send(await mail()))).reason,
    ).toBe('protocol')

    const mixed = await serve(standardAnswers(), '220-a\r\n250 b\r\n')
    expect(
      (await rejection(new SmtpTransport(settings(mixed.port)).send(await mail()))).reason,
    ).toBe('protocol')
  })

  it('refuses two reads at once, and fails pending reads when destroyed', async () => {
    const server = await serve(() => undefined, null)
    const connectionPromise = SmtpConnection.open(settings(server.port))
    const connection = await connectionPromise
    // No greeting: two reads at once are a framework bug, reported as such.
    const first = connection.read('greeting')
    const second = await rejection(connection.read('again'))
    expect(second.reason).toBe('protocol')
    connection.destroy()
    expect((await rejection(first)).reason).toBe('connection')
    expect((await rejection(connection.command('NOOP', 'noop'))).reason).toBe('connection')
  })

  it('parses EHLO extensions and describes replies without addresses', () => {
    expect(
      parseExtensions({
        code: 250,
        lines: ['mx', 'starttls', 'AUTH PLAIN', 'AUTH=LOGIN', 'SIZE 0', 'PIPELINING'],
      }),
    ).toEqual({ startTls: true, auth: ['PLAIN', 'LOGIN'], size: undefined, sizeExtension: true })
    expect(parseExtensions({ code: 250, lines: ['mx', 'SIZE abc'] }).size).toBeUndefined()
    expect(
      describeReply({
        code: 550,
        lines: ['5.1.1 <ada@example.com>: no', `\u0007${'z'.repeat(300)}`],
      }),
    ).toMatch(/^5\.1\.1 <\[address\]>: no {2}z+$/)
    expect(describeReply({ code: 550, lines: ['x'.repeat(500)] })).toHaveLength(200)
  })
})
