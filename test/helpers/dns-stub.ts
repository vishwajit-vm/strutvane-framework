/**
 * A local UDP DNS server for tests of the `'dns'` resolver (RFC-0042 §2.5): answers A and AAAA
 * questions from a table, can be slow or answer SERVFAIL, and never touches the network. Only the
 * parts of RFC 1035 the resolver needs: one question per query, answers with a name pointer.
 */
import { createSocket, type Socket } from 'node:dgram'
import { parseIp } from '../../src/security/ip.ts'

/** How the stub answers one host name. */
export interface StubAnswer {
  readonly a?: readonly string[]
  readonly aaaa?: readonly string[]
  /** Wait this long before answering. */
  readonly delayMs?: number
  /** Answer SERVFAIL instead. */
  readonly servfail?: boolean
}

/** A running stub. */
export interface DnsStub {
  /** `127.0.0.1:<port>`, for `dnsServerResolver([server])`. */
  readonly server: string
  /** Questions seen, as `name/A` or `name/AAAA`. */
  readonly seen: string[]
  close(): Promise<void>
}

const TYPE_A = 1
const TYPE_AAAA = 28

/**
 * Start a stub answering from `table` (host name → answer). Unknown names get an empty NOERROR
 * answer.
 *
 * @example
 * const stub = await startDnsStub({ 'hooks.test': { a: ['127.0.0.1'] } })
 */
export async function startDnsStub(table: Readonly<Record<string, StubAnswer>>): Promise<DnsStub> {
  const socket: Socket = createSocket('udp4')
  const seen: string[] = []
  const timers = new Set<NodeJS.Timeout>()
  socket.on('message', (query, remote) => {
    const question = parseQuestion(query)
    if (question === undefined) return
    seen.push(`${question.name}/${question.type === TYPE_AAAA ? 'AAAA' : 'A'}`)
    const answer = table[question.name] ?? {}
    const reply = buildReply(query, question, answer)
    const send = (): void => socket.send(reply, remote.port, remote.address)
    if (answer.delayMs === undefined) send()
    else {
      const timer = setTimeout(() => {
        timers.delete(timer)
        send()
      }, answer.delayMs)
      timers.add(timer)
    }
  })
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve))
  const { port } = socket.address()
  return {
    server: `127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        for (const timer of timers) clearTimeout(timer)
        socket.close(() => resolve())
      }),
  }
}

interface Question {
  readonly name: string
  readonly type: number
  /** The question section's bytes, copied into the reply. */
  readonly bytes: Buffer
}

function parseQuestion(query: Buffer): Question | undefined {
  if (query.length < 12) return undefined
  let offset = 12
  const labels: string[] = []
  for (;;) {
    const length = query[offset]
    if (length === undefined) return undefined
    offset += 1
    if (length === 0) break
    labels.push(query.subarray(offset, offset + length).toString('ascii'))
    offset += length
  }
  if (offset + 4 > query.length) return undefined
  const type = query.readUInt16BE(offset)
  return { name: labels.join('.').toLowerCase(), type, bytes: query.subarray(12, offset + 4) }
}

function buildReply(query: Buffer, question: Question, answer: StubAnswer): Buffer {
  const header = Buffer.alloc(12)
  query.copy(header, 0, 0, 2) // id
  const addresses = answer.servfail
    ? []
    : question.type === TYPE_A
      ? (answer.a ?? [])
      : question.type === TYPE_AAAA
        ? (answer.aaaa ?? [])
        : []
  header.writeUInt16BE(answer.servfail ? 0x8182 : 0x8180, 2) // response, RD, RA, rcode
  header.writeUInt16BE(1, 4) // one question
  header.writeUInt16BE(addresses.length, 6)
  const records = addresses.map((text) => record(question.type, text))
  return Buffer.concat([header, question.bytes, ...records])
}

function record(type: number, text: string): Buffer {
  const ip = parseIp(text)
  if (ip === undefined) throw new Error(`dns stub: ${text} is not an address`)
  const size = ip.version === 4 ? 4 : 16
  const head = Buffer.alloc(12)
  head.writeUInt16BE(0xc00c, 0) // pointer to the question's name
  head.writeUInt16BE(type, 2)
  head.writeUInt16BE(1, 4) // IN
  head.writeUInt32BE(60, 6) // TTL
  head.writeUInt16BE(size, 10)
  const data = Buffer.alloc(size)
  let value = ip.value
  for (let index = size - 1; index >= 0; index--) {
    data[index] = Number(value & 0xffn)
    value >>= 8n
  }
  return Buffer.concat([head, data])
}
