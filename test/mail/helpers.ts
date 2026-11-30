/**
 * Shared helpers for the mail suites: a message factory, a scripted in-process SMTP server for the
 * failure cases a real server won't produce (silence, hostile replies, injection), certificate
 * fetching and the Mailpit API for the real-server suites.
 */
import { randomBytes } from 'node:crypto'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import type { OutgoingMail } from '../../src/mail/contract.ts'
import type { MailError } from '../../src/mail/errors.ts'
import { buildMessage, DEFAULT_MAIL_LIMITS, type MessageDraft } from '../../src/mail/message.ts'
import { encodeMessage } from '../../src/mail/mime.ts'

/** The fixed time of the mail tests (2026-11-27T08:00:00Z). */
export const NOW: number = Date.UTC(2026, 10, 27, 8, 0, 0)

/** A unique recipient on the reserved `.test` domain, so parallel tests never see each other's mail. */
export function uniqueAddress(label = 'to'): string {
  return `${label}-${randomBytes(6).toString('hex')}@example.test`
}

/** A built and encoded mail from a draft (From defaults to sender@example.com). */
export async function outgoing(draft: MessageDraft): Promise<OutgoingMail> {
  const message = await buildMessage(
    draft,
    { address: 'sender@example.com', name: 'Sender' },
    DEFAULT_MAIL_LIMITS,
  )
  return {
    mailer: 'test',
    message,
    encoded: encodeMessage(message, { now: NOW, maxBytes: DEFAULT_MAIL_LIMITS.messageBytes }),
  }
}

/** The error a promise rejects with (fails the test if it resolves). */
export async function rejection(promise: Promise<unknown>): Promise<MailError> {
  try {
    await promise
  } catch (error) {
    return error as MailError
  }
  throw new Error('expected a rejection')
}

/** The error a function throws (fails the test if it returns). */
export function thrown(run: () => unknown): MailError {
  try {
    run()
  } catch (error) {
    return error as MailError
  }
  throw new Error('expected an error')
}

/** One step of a scripted server: what it does when a command line (or DATA body) arrives. */
export type ScriptStep = (line: string, socket: Socket) => void

/**
 * A scripted SMTP server: sends `greeting` on connect (unless `null`), records every line it
 * receives, and answers each line with `answer(line, socket)`. Data after `DATA`'s 354 is
 * collected until the lone `.` and then answered as the line `<data>`.
 */
export class ScriptedServer {
  readonly lines: string[] = []
  readonly bodies: string[] = []
  readonly #server: Server
  readonly #sockets = new Set<Socket>()
  port = 0

  constructor(
    answer: (line: string, socket: Socket) => void,
    greeting: string | null = '220 scripted ESMTP\r\n',
  ) {
    this.#server = createServer((socket) => {
      this.#sockets.add(socket)
      socket.on('close', () => this.#sockets.delete(socket))
      socket.on('error', () => undefined)
      if (greeting !== null) socket.write(greeting)
      let buffer = ''
      let inData = false
      let body = ''
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('latin1')
        for (;;) {
          const end = buffer.indexOf('\r\n')
          if (end === -1) break
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          if (inData) {
            if (line === '.') {
              inData = false
              this.bodies.push(body)
              body = ''
              answer('<data>', socket)
            } else body += `${line}\r\n`
            continue
          }
          this.lines.push(line)
          if (line === 'DATA') inData = true
          answer(line, socket)
        }
      })
    })
  }

  /** Listen on a free port on 127.0.0.1. */
  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve))
    const address = this.#server.address()
    this.port = typeof address === 'object' && address !== null ? address.port : 0
    return this
  }

  /** Close every connection and the server. */
  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }
}

/**
 * A well-behaved answer function for {@link ScriptedServer}: EHLO with `extensions`, 250 for
 * MAIL/RCPT/RSET, 354 for DATA, 250 after the data, 221 for QUIT. `override` answers first when it
 * returns `true`.
 */
export function standardAnswers(
  extensions: readonly string[] = ['SIZE 10485760'],
  override?: (line: string, socket: Socket) => boolean,
): (line: string, socket: Socket) => void {
  return (line, socket) => {
    if (override?.(line, socket) === true) return
    const verb = line.split(' ')[0]?.toUpperCase()
    if (verb === 'EHLO') {
      const all = ['scripted', ...extensions]
      socket.write(
        all
          .map((entry, index) => `250${index === all.length - 1 ? ' ' : '-'}${entry}\r\n`)
          .join(''),
      )
    } else if (verb === 'HELO' || verb === 'MAIL' || verb === 'RCPT' || verb === 'RSET')
      socket.write('250 ok\r\n')
    else if (verb === 'DATA') socket.write('354 go ahead\r\n')
    else if (line === '<data>') socket.write('250 2.0.0 queued as SCRIPTED\r\n')
    else if (verb === 'QUIT') {
      socket.write('221 bye\r\n')
      socket.end()
    } else socket.write('502 not implemented\r\n')
  }
}

/** The PEM certificate a TLS server presents (STARTTLS when `implicit` is false). */
export function fetchCertificate(port: number, implicit: boolean): Promise<string> {
  const pem = (raw: Buffer): string =>
    `-----BEGIN CERTIFICATE-----\n${(raw.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----\n`
  return new Promise((resolve, reject) => {
    const upgrade = (socket?: Socket): void => {
      const secure = tlsConnect(
        socket === undefined
          ? { host: '127.0.0.1', port, servername: 'localhost', rejectUnauthorized: false }
          : { socket, servername: 'localhost', rejectUnauthorized: false },
        () => {
          const raw = secure.getPeerCertificate().raw
          secure.destroy()
          resolve(pem(raw))
        },
      )
      secure.on('error', reject)
    }
    if (implicit) return upgrade()
    const socket = connect({ host: '127.0.0.1', port })
    let buffer = ''
    let stage = 0
    socket.on('error', reject)
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1')
      if (stage === 0 && /^220 /m.test(buffer)) {
        stage = 1
        buffer = ''
        socket.write('EHLO cert.test\r\n')
      } else if (stage === 1 && /^250 /m.test(buffer)) {
        stage = 2
        buffer = ''
        socket.write('STARTTLS\r\n')
      } else if (stage === 2 && /^220 /m.test(buffer)) {
        stage = 3
        socket.removeAllListeners('data')
        upgrade(socket)
      }
    })
  })
}

/** One message as Mailpit's API describes it (the fields the tests read). */
export interface MailpitMessage {
  readonly ID: string
  readonly Subject: string
  readonly From: { readonly Name: string; readonly Address: string }
  readonly To: readonly { readonly Name: string; readonly Address: string }[] | null
  readonly Cc: readonly { readonly Name: string; readonly Address: string }[] | null
  readonly Text: string
  readonly HTML: string
  readonly Username?: string
  readonly Attachments: readonly {
    readonly PartID: string
    readonly FileName: string
    readonly ContentType: string
    readonly Size: number
  }[]
}

/** The messages Mailpit holds for one recipient (in To by default, or in `field`). */
export async function mailpitFor(
  api: string,
  address: string,
  field: 'to' | 'cc' | 'bcc' = 'to',
): Promise<MailpitMessage[]> {
  const response = await fetch(
    `${api}/api/v1/search?query=${encodeURIComponent(`${field}:${address}`)}`,
  )
  const list = (await response.json()) as { messages: { ID: string }[] }
  return Promise.all(
    list.messages.map(
      async (entry) =>
        (await (await fetch(`${api}/api/v1/message/${entry.ID}`)).json()) as MailpitMessage,
    ),
  )
}

/** The raw source of one stored message. */
export async function mailpitRaw(api: string, id: string): Promise<string> {
  return (await fetch(`${api}/api/v1/message/${id}/raw`)).text()
}

/** The bytes of one attachment part. */
export async function mailpitPart(api: string, id: string, part: string): Promise<Uint8Array> {
  return new Uint8Array(
    await (await fetch(`${api}/api/v1/message/${id}/part/${part}`)).arrayBuffer(),
  )
}
