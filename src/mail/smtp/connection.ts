/**
 * One SMTP connection: a socket, a reply reader with limits, STARTTLS, and the DATA writer.
 *
 * Defences against a broken or hostile server (each fails the send with `mail_transport_failed`):
 * - every reply has a deadline (`commandTimeoutMs`), and connecting has its own;
 * - a reply line longer than {@link MAX_REPLY_LINE} octets, or a reply of more than
 *   {@link MAX_REPLY_LINES} lines, is a protocol error (no unbounded buffering);
 * - data the server sends *ahead* of its STARTTLS answer is refused: it would otherwise be read
 *   as if it came over TLS (the classic STARTTLS response-injection attack, CVE-2011-0411 class);
 * - TLS always verifies the certificate and the host name, TLS 1.2 or newer.
 *
 * The socket is destroyed on every failure; {@link SmtpConnection.destroy} is idempotent.
 *
 * @module
 */
import { isIP, connect as netConnect, type Socket } from 'node:net'
import { type TLSSocket, connect as tlsConnect } from 'node:tls'
import { type MailError, transportFailed } from '../errors.ts'

/** Longest reply line we accept (RFC 5321 allows 512; extensions make some longer). */
export const MAX_REPLY_LINE = 4096
/** Most lines in one (multi-line) reply. */
export const MAX_REPLY_LINES = 128

/**
 * One server reply: the code and the text of each line.
 *
 * @example
 * const reply: SmtpReply = { code: 250, lines: ['mail.example.com', 'STARTTLS', 'SIZE 35882577'] }
 */
export interface SmtpReply {
  readonly code: number
  readonly lines: readonly string[]
}

/**
 * Where to connect and how (a subset of `SmtpSettings`, so tests can connect anywhere).
 *
 * @example
 * const target: SmtpTarget = { host: '127.0.0.1', port: 1025, implicitTls: false, connectTimeoutMs: 10_000, commandTimeoutMs: 30_000 }
 */
export interface SmtpTarget {
  readonly host: string
  readonly port: number
  readonly implicitTls: boolean
  readonly connectTimeoutMs: number
  readonly commandTimeoutMs: number
  readonly ca?: string
}

type Waiter = {
  readonly resolve: (reply: SmtpReply) => void
  readonly reject: (error: MailError) => void
  readonly timer: NodeJS.Timeout
}

/**
 * An open SMTP connection. Use {@link SmtpConnection.open}.
 *
 * @example
 * const connection = await SmtpConnection.open(target)
 * const greeting = await connection.read('greeting')
 */
export class SmtpConnection {
  #socket: Socket | TLSSocket
  #secure: boolean
  readonly #target: SmtpTarget
  #buffer = ''
  #lines: string[] = []
  readonly #replies: SmtpReply[] = []
  #waiter: Waiter | undefined
  #failure: MailError | undefined

  private constructor(socket: Socket | TLSSocket, secure: boolean, target: SmtpTarget) {
    this.#socket = socket
    this.#secure = secure
    this.#target = target
    this.#listen(socket)
  }

  /**
   * Connect (with TLS straight away for implicit TLS), within `connectTimeoutMs`.
   *
   * @example
   * const connection = await SmtpConnection.open({ host: 'smtp.example.com', port: 465, implicitTls: true, connectTimeoutMs: 10_000, commandTimeoutMs: 30_000 })
   */
  static open(target: SmtpTarget): Promise<SmtpConnection> {
    return new Promise((resolve, reject) => {
      const socket = target.implicitTls
        ? tlsConnect({ ...tlsOptions(target), port: target.port })
        : netConnect({ host: target.host, port: target.port })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(
          transportFailed(
            'timeout',
            `No connection to ${target.host}:${target.port} within ${target.connectTimeoutMs / 1000}s. Check MAIL_HOST and MAIL_PORT, and that the server is reachable from here.`,
            { step: 'connect' },
          ),
        )
      }, target.connectTimeoutMs)
      const ready = target.implicitTls ? 'secureConnect' : 'connect'
      socket.once(ready, () => {
        clearTimeout(timer)
        socket.removeAllListeners('error')
        resolve(new SmtpConnection(socket, target.implicitTls, target))
      })
      socket.once('error', (error: Error) => {
        clearTimeout(timer)
        socket.destroy()
        reject(socketError(error, target, 'connect'))
      })
    })
  }

  /** Whether the connection is encrypted (implicit TLS or STARTTLS done). */
  get secure(): boolean {
    return this.#secure
  }

  /**
   * The next reply, within `commandTimeoutMs`. `step` names it in errors (`greeting`, `ehlo`…).
   *
   * @example
   * const reply = await connection.read('greeting')
   */
  read(step: string): Promise<SmtpReply> {
    // A reply that arrived before a failure (a 554 followed by a close) is still the answer.
    const ready = this.#replies.shift()
    if (ready !== undefined) return Promise.resolve(ready)
    if (this.#failure !== undefined) return Promise.reject(this.#failure)
    if (this.#waiter !== undefined)
      return Promise.reject(
        transportFailed('protocol', 'Two SMTP reads were started at once (a framework bug).', {
          step,
        }),
      )
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#fail(
          transportFailed(
            'timeout',
            `The mail server did not answer within ${this.#target.commandTimeoutMs / 1000}s (${step}). Raise MAIL_TIMEOUT if it is just slow.`,
            { step },
          ),
        )
      }, this.#target.commandTimeoutMs)
      this.#waiter = { resolve, reject, timer }
    })
  }

  /**
   * Send one command line and read its reply.
   *
   * @example
   * const reply = await connection.command('EHLO app.example.com', 'ehlo')
   */
  async command(line: string, step: string): Promise<SmtpReply> {
    await this.#write(`${line}\r\n`, step)
    return this.read(step)
  }

  /**
   * Upgrade to TLS after the server's `220` to `STARTTLS`. Refuses if the server already sent
   * more data (response injection).
   *
   * @example
   * await connection.command('STARTTLS', 'starttls')
   * await connection.upgrade()
   */
  upgrade(): Promise<void> {
    if (this.#buffer !== '' || this.#replies.length > 0 || this.#lines.length > 0)
      return Promise.reject(
        this.#fail(
          transportFailed(
            'tls_failed',
            'The mail server sent data before the TLS handshake (a STARTTLS injection attempt, or a broken server). Nothing was sent.',
            { step: 'starttls' },
          ),
        ),
      )
    const plain = this.#socket
    plain.removeAllListeners('data')
    plain.removeAllListeners('error')
    plain.removeAllListeners('close')
    // Errors of the wrapped socket surface on the TLS socket; this keeps them from being unhandled.
    plain.on('error', () => undefined)
    return new Promise((resolve, reject) => {
      const secure = tlsConnect({ socket: plain, ...tlsOptions(this.#target) })
      const timer = setTimeout(() => {
        secure.destroy()
        plain.destroy()
        reject(
          this.#fail(
            transportFailed(
              'timeout',
              `The TLS handshake did not finish within ${this.#target.commandTimeoutMs / 1000}s.`,
              { step: 'starttls' },
            ),
          ),
        )
      }, this.#target.commandTimeoutMs)
      secure.once('secureConnect', () => {
        clearTimeout(timer)
        secure.removeAllListeners('error')
        this.#socket = secure
        this.#secure = true
        this.#listen(secure)
        resolve()
      })
      secure.once('error', (error: Error) => {
        clearTimeout(timer)
        secure.destroy()
        plain.destroy()
        reject(this.#fail(socketError(error, this.#target, 'starttls')))
      })
    })
  }

  /**
   * Write the message after `354`: dot-stuffed, CRLF-terminated, then `.`.
   *
   * @example
   * await connection.writeData(encoded.raw)
   */
  writeData(raw: Uint8Array): Promise<void> {
    // The encoder only produces 7-bit text, so latin1 maps bytes to characters one to one.
    let text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('latin1')
    text = text.replace(/(^|\r\n)\./g, '$1..')
    if (!text.endsWith('\r\n')) text += '\r\n'
    return this.#write(`${text}.\r\n`, 'data')
  }

  /**
   * Fail every pending read with `error` and close the socket (idempotent).
   *
   * @example
   * connection.destroy()
   */
  destroy(error?: MailError): void {
    if (error !== undefined) this.#fail(error)
    else this.#socket.destroy()
  }

  #write(text: string, step: string): Promise<void> {
    if (this.#failure !== undefined) return Promise.reject(this.#failure)
    return new Promise((resolve, reject) => {
      this.#socket.write(text, 'latin1', (error) => {
        if (error === undefined || error === null) resolve()
        else reject(this.#failure ?? this.#fail(socketError(error, this.#target, step)))
      })
    })
  }

  #listen(socket: Socket | TLSSocket): void {
    socket.on('data', (chunk: Buffer) => this.#receive(chunk.toString('latin1')))
    socket.on('error', (error: Error) => {
      this.#fail(socketError(error, this.#target, 'read'))
    })
    socket.on('close', () => {
      this.#fail(
        transportFailed('connection', 'The mail server closed the connection unexpectedly.', {
          step: 'read',
        }),
      )
    })
  }

  #receive(text: string): void {
    this.#buffer += text
    for (;;) {
      const end = this.#buffer.indexOf('\n')
      if (end === -1) break
      const line = this.#buffer.slice(0, end).replace(/\r$/, '')
      this.#buffer = this.#buffer.slice(end + 1)
      if (!this.#line(line)) return
    }
    if (this.#buffer.length > MAX_REPLY_LINE)
      this.#fail(protocol(`a reply line is longer than ${MAX_REPLY_LINE} octets`))
  }

  /** Take one reply line; `false` when the connection failed. */
  #line(line: string): boolean {
    if (line.length > MAX_REPLY_LINE) {
      this.#fail(protocol(`a reply line is longer than ${MAX_REPLY_LINE} octets`))
      return false
    }
    const match = /^(\d{3})(?:([ -])(.*))?$/s.exec(line)
    if (match === null) {
      this.#fail(protocol('a reply line does not start with a 3-digit code'))
      return false
    }
    const code = match[1] ?? ''
    const first = this.#lines[0]
    if (first !== undefined && !first.startsWith(code)) {
      this.#fail(protocol('the lines of one reply have different codes'))
      return false
    }
    this.#lines.push(line)
    if (this.#lines.length > MAX_REPLY_LINES) {
      this.#fail(protocol(`a reply has more than ${MAX_REPLY_LINES} lines`))
      return false
    }
    if (match[2] === '-') return true
    const reply: SmtpReply = Object.freeze({
      code: Number(code),
      lines: Object.freeze(this.#lines.map((entry) => entry.slice(4))),
    })
    this.#lines = []
    const waiter = this.#waiter
    if (waiter === undefined) this.#replies.push(reply)
    else {
      this.#waiter = undefined
      clearTimeout(waiter.timer)
      waiter.resolve(reply)
    }
    return true
  }

  #fail(error: MailError): MailError {
    this.#failure ??= error
    this.#socket.destroy()
    const waiter = this.#waiter
    if (waiter !== undefined) {
      this.#waiter = undefined
      clearTimeout(waiter.timer)
      waiter.reject(this.#failure)
    }
    return this.#failure
  }
}

function tlsOptions(target: SmtpTarget): {
  readonly host: string
  readonly servername?: string
  readonly ca?: string
  readonly minVersion: 'TLSv1.2'
  readonly rejectUnauthorized: true
} {
  return {
    // The name the certificate is checked against. It must be set for STARTTLS too: there Node
    // gets only the socket, and without `host` it would check the certificate against
    // "localhost" instead of the server we meant (a regression test covers this).
    host: target.host,
    // SNI only for names: RFC 6066 forbids IP addresses as server names.
    ...(isIP(target.host) === 0 ? { servername: target.host } : {}),
    ...(target.ca === undefined ? {} : { ca: target.ca }),
    minVersion: 'TLSv1.2',
    rejectUnauthorized: true,
  }
}

function protocol(what: string): MailError {
  return transportFailed(
    'protocol',
    `The mail server broke the SMTP protocol (${what}). Check MAIL_HOST and MAIL_PORT point at an SMTP server.`,
    { step: 'read' },
  )
}

/** A socket error as a `MailError`: certificate problems are `tls_failed`, the rest `connection`. */
function socketError(error: Error, target: SmtpTarget, step: string): MailError {
  const code = (error as { code?: unknown }).code
  const errno = typeof code === 'string' ? code : 'unknown'
  const tls =
    errno.startsWith('ERR_TLS') ||
    errno.startsWith('ERR_SSL') ||
    /CERT|SELF_SIGNED|UNABLE_TO|SSL|TLS/.test(errno)
  if (tls)
    return transportFailed(
      'tls_failed',
      `The TLS connection to ${target.host}:${target.port} failed (${errno}). The certificate must be valid for the host name; for a private CA set MAIL_TLS_CA. Verification can't be turned off.`,
      { step, error: errno },
      { cause: error },
    )
  return transportFailed(
    'connection',
    `The connection to ${target.host}:${target.port} failed (${errno}). Check MAIL_HOST and MAIL_PORT, and that the mail server (Mailpit in development) is running.`,
    { step, error: errno },
    { cause: error },
  )
}
