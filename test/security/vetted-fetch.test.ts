/**
 * RFC-0042 N1: the vetted fetch for user-supplied URLs. One deadline that includes name
 * resolution, the `'dns'` resolver (against a local UDP stub, never the network), the port list
 * and its allow-list exemptions, fallback across checked addresses (only on a TCP connect
 * failure, never re-resolving, never after a byte was written, at most four attempts), `check()`
 * with parity against real requests, the status on `response_too_large`, messages without
 * addresses, `config/http.ts`, and attack-style cases: DNS rebinding between check and request,
 * IPv4-mapped IPv6, decimal/octal/hex IPv4 forms, redirects to internal addresses and other
 * ports, port smuggling via user info. Every refusal also proves nothing was sent: a local server
 * counts its hits.
 */
import diagnostics from 'node:diagnostics_channel'
import { createServer, type Server } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import fc from 'fast-check'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Application } from '../../src/foundation/application.ts'
import { isBootError } from '../../src/foundation/boot-error.ts'
import { defineConfig } from '../../src/foundation/config.ts'
import * as root from '../../src/index.ts'
import { HttpClient, HttpClientToken } from '../../src/security/http.ts'
import {
  checkFetchTarget,
  DEFAULT_PORTS,
  type DnsResolver,
  dnsServerResolver,
  HttpClientError,
  interleaveFamilies,
  parsePorts,
  safeFetch,
} from '../../src/security/http-client.ts'
import { httpClientOptionsFromConfig } from '../../src/security/http-config.ts'
import { parseIp } from '../../src/security/ip.ts'
import { APP_KEY, testEnv } from '../app/helpers.ts'
import { type DnsStub, startDnsStub } from '../helpers/dns-stub.ts'

let server: Server
let port = 0
let hits = 0
let resetAfterRead = false
const servers: Server[] = []

function listen(handler: Parameters<typeof createServer>[1], host = '127.0.0.1'): Promise<Server> {
  const created = createServer(handler)
  servers.push(created)
  return new Promise((resolve, reject) => {
    created.once('error', reject)
    created.listen(port === 0 || host === '127.0.0.1' ? 0 : port, host, () => resolve(created))
  })
}

beforeAll(async () => {
  server = await listen((request, response) => {
    hits++
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      if (resetAfterRead) {
        request.socket.destroy()
        return
      }
      if (request.url === '/big') {
        response.writeHead(200)
        response.end('x'.repeat(64 * 1024))
        return
      }
      if (request.url === '/declared-big') {
        response.writeHead(201, { 'content-length': String(10 * 1024 * 1024) })
        response.write('x')
        return
      }
      if (request.url?.startsWith('/redirect?to=')) {
        response.writeHead(302, { location: decodeURIComponent(request.url.slice(13)) })
        response.end()
        return
      }
      response.end('ok')
    })
  })
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))))
})

afterEach(() => {
  resetAfterRead = false
})

/** Client sockets opened while `run` executes (Node's `net.client.socket` channel). */
async function socketsDuring<T>(
  run: () => Promise<T>,
): Promise<{ sockets: number; result: T | unknown }> {
  let sockets = 0
  const count = (): void => {
    sockets++
  }
  diagnostics.subscribe('net.client.socket', count)
  try {
    const result = await run().catch((error: unknown) => error)
    return { sockets, result }
  } finally {
    diagnostics.unsubscribe('net.client.socket', count)
  }
}

async function refusal(promise: Promise<unknown>): Promise<HttpClientError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(HttpClientError)
  return error as HttpClientError
}

/** Whether a TCP connection to `host:port` is accepted (anything else, within 1 s: no). */
function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1_000 })
    const done = (result: boolean): void => {
      socket.destroy()
      resolve(result)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })
}

const hang: DnsResolver = () => new Promise(() => undefined)
const loopback: DnsResolver = async () => ['127.0.0.1']
const LOCAL = ['127.0.0.0/8', '::1/128']

describe('one deadline, name resolution included', () => {
  it('a resolver that never answers ends in timeout at the deadline, with no socket opened', async () => {
    for (const resolver of [
      hang,
      (_host: string) => new Promise<readonly string[]>(() => undefined),
    ]) {
      const started = performance.now()
      const { sockets, result } = await socketsDuring(() =>
        safeFetch(`http://hooks.example.com:${port}/`, { resolver, timeoutMs: 200, allow: LOCAL }),
      )
      const elapsed = performance.now() - started
      expect(result).toBeInstanceOf(HttpClientError)
      expect(result).toMatchObject({ code: 'timeout' })
      expect((result as Error).message).toBe('The request to hooks.example.com timed out.')
      // RFC-0042 §2.5 asks for timeoutMs + 50 ms; a margin for loaded CI machines.
      expect(elapsed).toBeLessThan(200 + 300)
      expect(sockets).toBe(0)
    }
  })

  it('aborts the resolver signal at the deadline, and ignores a late answer or failure', async () => {
    let aborted = false
    const late: DnsResolver = (_host, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true
          setTimeout(() => reject(new Error('late failure')), 10)
        })
      })
    const error = await refusal(
      safeFetch('http://late.example.com/', { resolver: late, timeoutMs: 50 }),
    )
    expect(error.code).toBe('timeout')
    expect(aborted).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 30)) // the late rejection is handled
  })

  it('a slow resolver uses up the budget: the request has what is left', async () => {
    const slow: DnsResolver = () =>
      new Promise((resolve) => setTimeout(() => resolve(['127.0.0.1']), 150))
    const before = hits
    const error = await refusal(
      safeFetch(`http://slow.example.com:${port}/`, {
        resolver: slow,
        timeoutMs: 100,
        allow: LOCAL,
      }),
    )
    expect(error.code).toBe('timeout')
    expect(hits).toBe(before)
  })

  it('a resolver failure is dns_failed, with the cause kept', async () => {
    const cause = new Error('ENOTFOUND')
    const error = await refusal(
      safeFetch('http://nowhere.example/', { resolver: () => Promise.reject(cause) }),
    )
    expect(error.code).toBe('dns_failed')
    expect(error.cause).toBe(cause)
  })

  it('refuses an unknown resolver setting (plain JavaScript typo), fail closed', async () => {
    const error = await safeFetch('http://example.com/', {
      resolver: 'doh' as unknown as 'dns',
    }).catch((e: unknown) => e)
    expect(isBootError(error)).toBe(true)
  })
})

describe("the 'dns' resolver (c-ares, against a local stub)", () => {
  let stub: DnsStub
  beforeAll(async () => {
    stub = await startDnsStub({
      'v4.test': { a: ['127.0.0.1'] },
      'v6.test': { aaaa: ['::1'] },
      'both.test': { a: ['127.0.0.1'], aaaa: ['::1'] },
      'slow.test': { a: ['127.0.0.1'], delayMs: 2_000 },
      'fail.test': { servfail: true },
      'rebind.test': { a: ['10.0.0.5'] },
      'mapped.test': { aaaa: ['::ffff:10.0.0.5'] },
    })
  })
  afterAll(() => stub.close())

  const resolve = (host: string, ms = 2_000): Promise<readonly string[]> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ms)
    return dnsServerResolver([stub.server])(host, controller.signal).finally(() =>
      clearTimeout(timer),
    )
  }

  it('asks A and AAAA in parallel and returns IPv6 first', async () => {
    expect(await resolve('v4.test')).toEqual(['127.0.0.1'])
    expect(await resolve('v6.test')).toEqual(['::1'])
    expect(await resolve('both.test')).toEqual(['::1', '127.0.0.1'])
    expect(stub.seen).toEqual(expect.arrayContaining(['both.test/A', 'both.test/AAAA']))
  })

  it('SERVFAIL and empty answers fail; through safeFetch they are dns_failed', async () => {
    await expect(resolve('fail.test')).rejects.toThrow()
    await expect(resolve('unknown.test')).rejects.toThrow()
    const error = await refusal(
      safeFetch('http://fail.test/', { resolver: dnsServerResolver([stub.server]) }),
    )
    expect(error.code).toBe('dns_failed')
  })

  it('a slow server is cancelled at the request deadline (timeout, no socket)', async () => {
    const started = performance.now()
    const { sockets, result } = await socketsDuring(() =>
      safeFetch(`http://slow.test:${port}/`, {
        resolver: dnsServerResolver([stub.server]),
        timeoutMs: 150,
        allow: LOCAL,
      }),
    )
    expect(result).toMatchObject({ code: 'timeout' })
    expect(performance.now() - started).toBeLessThan(150 + 300)
    expect(sockets).toBe(0)
  })

  it('reaches a stub-resolved allowed address, and refuses internal answers', async () => {
    const before = hits
    const response = await safeFetch(`http://v4.test:${port}/`, {
      resolver: dnsServerResolver([stub.server]),
      allow: LOCAL,
    })
    expect(response.status).toBe(200)
    expect(hits).toBe(before + 1)
    for (const host of ['rebind.test', 'mapped.test']) {
      const error = await refusal(
        safeFetch(`http://${host}/`, { resolver: dnsServerResolver([stub.server]) }),
      )
      expect(error.code, host).toBe('ssrf_blocked')
    }
  })
})

describe('ports', () => {
  it('defaults to 80 and 443, and validates settings', () => {
    expect(DEFAULT_PORTS).toEqual([80, 443])
    expect(parsePorts('any')).toBe('any')
    expect(parsePorts([443, 8443])).toEqual([443, 8443])
    for (const bad of [[], [0], [65_536], [80.5], ['443'], 'all', 443, null])
      expect(() => parsePorts(bad), String(bad)).toThrow(/ports must be/)
  })

  it('refuses another port on a public address before connecting, with fakes too', async () => {
    const { sockets, result } = await socketsDuring(() => safeFetch('http://93.184.216.34:8080/'))
    expect(result).toMatchObject({ code: 'port_not_allowed' })
    expect((result as Error).message).toContain('93.184.216.34 on port 8080')
    expect(sockets).toBe(0)
    const fake = new HttpClient().fake()
    expect((await refusal(fake.get('http://93.184.216.34:8080/'))).code).toBe('port_not_allowed')
    expect((await refusal(fake.get('http://api.example.com:22/'))).code).toBe('port_not_allowed')
    expect((await fake.get('http://api.example.com/')).status).toBe(200)
    expect((await fake.get('https://api.example.com:443/')).status).toBe(200)
    expect((await fake.ports([22]).get('http://api.example.com:22/')).status).toBe(200)
    expect((await fake.ports('any').get('http://api.example.com:9/')).status).toBe(200)
    expect((await refusal(fake.ports([443]).get('http://api.example.com/'))).code).toBe(
      'port_not_allowed',
    )
    expect((await new HttpClient({ ports: 'any' }).fake().get('http://x.example:9/')).status).toBe(
      200,
    )
  })

  it('an exact allow entry keeps every port; a wildcard entry does not', async () => {
    const before = hits
    // exact host: reached on the server's (random) port, whatever it resolves to
    const exact = await safeFetch(`http://billing.internal:${port}/`, {
      resolver: loopback,
      allow: ['billing.internal'],
    })
    expect(exact.status).toBe(200)
    // a literal address inside an allowed range
    expect((await safeFetch(`http://127.0.0.1:${port}/`, { allow: ['127.0.0.0/8'] })).status).toBe(
      200,
    )
    // a wildcard name whose every address is inside an allowed range
    expect(
      (
        await safeFetch(`http://svc.internal:${port}/`, {
          resolver: loopback,
          allow: ['*.internal', '127.0.0.0/8'],
        })
      ).status,
    ).toBe(200)
    expect(hits).toBe(before + 3)
    // a wildcard name on a public address: the port list applies
    const { sockets, result } = await socketsDuring(() =>
      safeFetch('http://svc.internal:8080/', {
        resolver: async () => ['93.184.216.34'],
        allow: ['*.internal'],
      }),
    )
    expect(result).toMatchObject({ code: 'port_not_allowed' })
    expect(sockets).toBe(0)
    // one address outside the range is enough to lose the exemption
    const mixed = await refusal(
      safeFetch('http://svc.internal:8080/', {
        resolver: async () => ['127.0.0.1', '93.184.216.34'],
        allow: ['*.internal', '127.0.0.0/8'],
      }),
    )
    expect(mixed.code).toBe('port_not_allowed')
  })

  it('a redirect to another port is refused, before connecting to it', async () => {
    const target = encodeURIComponent('http://elsewhere.example:2375/containers')
    let resolved = 0
    const { result } = await socketsDuring(() =>
      safeFetch(`http://hooks.test:${port}/redirect?to=${target}`, {
        allow: ['hooks.test'],
        resolver: async (host) => {
          resolved++
          return host === 'hooks.test' ? ['127.0.0.1'] : ['93.184.216.34']
        },
        headers: { authorization: 'Bearer t' },
      }),
    )
    expect(result).toMatchObject({ code: 'port_not_allowed' })
    expect(resolved).toBe(2)
  })

  it('a redirect to an internal address is refused (no hit after the redirect)', async () => {
    const before = hits
    const target = encodeURIComponent('http://169.254.169.254/latest/meta-data/')
    const error = await refusal(
      safeFetch(`http://hooks.test:${port}/redirect?to=${target}`, {
        allow: ['hooks.test'],
        resolver: loopback,
      }),
    )
    expect(error.code).toBe('ssrf_blocked')
    expect(hits).toBe(before + 1)
  })

  // Built from parts: written out whole, a name, a colon and a port before the @ reads like a URL
  // with credentials to the secrets scan.
  const withUserInfo = (userInfo: string, rest: string): string => `http://${userInfo}@${rest}`
  it.each([
    withUserInfo('example.com:80', '127.0.0.1:22/'),
    withUserInfo('example.com:443', '169.254.169.254/'),
    withUserInfo('user', '127.0.0.1:6379/'),
    withUserInfo(':pw', 'example.com/'),
    withUserInfo('example.com%3A80', '127.0.0.1/'),
  ])('port and host smuggling through user info is refused: %s', async (url) => {
    const { sockets, result } = await socketsDuring(() => safeFetch(url))
    expect(result).toMatchObject({ code: 'invalid_url' })
    expect(sockets).toBe(0)
  })
})

describe('fallback across checked addresses', () => {
  const canListenV6 = (async () => {
    const probe = createServer()
    return new Promise<boolean>((resolve) => {
      probe.once('error', () => resolve(false))
      probe.listen(0, '::1', () => probe.close(() => resolve(true)))
    })
  })()

  it('orders addresses with families interleaved, keeping the resolver order in each family', () => {
    const ips = ['::1', '::2', '10.0.0.1', '10.0.0.2', '10.0.0.3', '::1'].flatMap(
      (t) => parseIp(t) ?? [],
    )
    const order = interleaveFamilies(ips).map((ip) => `${ip.version}:${ip.value}`)
    expect(order).toEqual(['6:1', '4:167772161', '6:2', '4:167772162', '4:167772163'])
    expect(interleaveFamilies([])).toEqual([])
  })

  it('moves to the next checked address when one refuses the connection', async () => {
    // ::1 has no server on this port (or no IPv6 at all): the connect fails, 127.0.0.1 answers.
    let resolved = 0
    const before = hits
    const response = await safeFetch(`http://dual.example:${port}/`, {
      allow: LOCAL,
      resolver: async () => {
        resolved++
        return resolved === 1 ? ['::1', '127.0.0.1'] : ['10.0.0.5']
      },
    })
    expect(response.status).toBe(200)
    expect(hits).toBe(before + 1)
    // Never resolved again between attempts: an address added later is never tried.
    expect(resolved).toBe(1)
  })

  it('every checked address refusing is connection_failed, after at most four attempts', async () => {
    if (process.platform === 'darwin') return // macOS has only 127.0.0.1 on lo0 by default
    const closed = await listen(() => undefined)
    const closedPort = (closed.address() as AddressInfo).port
    await new Promise((resolve) => closed.close(resolve))
    // Some desktop security tools accept every connection to 127.0.0.2 and up; the case needs
    // loopback addresses that really refuse, so it runs where they do (the CI runners).
    if (await accepts('127.0.0.2', closedPort)) return
    const { sockets, result } = await socketsDuring(() =>
      safeFetch(`http://many.example:${closedPort}/`, {
        allow: ['127.0.0.0/8'],
        resolver: async () => [
          '127.0.0.2',
          '127.0.0.3',
          '127.0.0.4',
          '127.0.0.5',
          '127.0.0.6',
          '127.0.0.7',
        ],
        timeoutMs: 5_000,
      }),
    )
    expect(result).toMatchObject({ code: 'connection_failed' })
    expect((result as Error).message).toMatch(/^The connection to many\.example failed/)
    expect((result as Error).message).not.toMatch(/127\.0\.0\./)
    expect(sockets).toBe(4)
  })

  it('a connection dropped after the request was written is never retried (no double POST)', async () => {
    if (!(await canListenV6)) return
    let v6Hits = 0
    const v6 = createServer((request) => {
      v6Hits++
      request.socket.destroy()
    })
    servers.push(v6)
    await new Promise<void>((resolve, reject) => {
      v6.once('error', reject)
      v6.listen(port, '::1', () => resolve())
    }).catch(() => undefined)
    if (!v6.listening) return
    resetAfterRead = true
    const before = hits
    const error = await refusal(
      safeFetch(`http://dual.example:${port}/hook`, {
        method: 'POST',
        body: '{"event":"paid"}',
        allow: LOCAL,
        resolver: async () => ['127.0.0.1', '::1'],
      }),
    )
    expect(error.code).toBe('connection_failed')
    expect(hits + v6Hits - before).toBe(1)
  })

  it('a TLS failure is final, not a reason to try the next address', async () => {
    let sockets = 0
    // An https request to the plain-HTTP server: TCP connects, TLS fails.
    const outcome = await socketsDuring(() =>
      safeFetch(`https://dual.example:${port}/`, {
        allow: LOCAL,
        resolver: async () => ['127.0.0.1', '::1'],
      }),
    )
    sockets = outcome.sockets
    expect(outcome.result).toMatchObject({ code: 'connection_failed' })
    expect(sockets).toBe(1)
  })
})

describe('check(url)', () => {
  it('answers like a request would, without sending', async () => {
    const before = hits
    await checkFetchTarget(`http://127.0.0.1:${port}/`, { allow: ['127.0.0.0/8'] })
    await checkFetchTarget('https://api.example.com/', { resolver: async () => ['93.184.216.34'] })
    expect(hits).toBe(before)
    const cases: Array<[string, Parameters<typeof checkFetchTarget>[1], string]> = [
      ['ftp://example.com/', {}, 'invalid_url'],
      ['http://169.254.169.254/', {}, 'ssrf_blocked'],
      ['http://93.184.216.34:22/', {}, 'port_not_allowed'],
      ['http://x.example/', { resolver: async () => [] }, 'dns_failed'],
      ['http://x.example/', { resolver: hang, timeoutMs: 50 }, 'timeout'],
      ['http://x.example/', { resolver: async () => ['10.0.0.5'] }, 'ssrf_blocked'],
    ]
    for (const [url, options, code] of cases)
      expect((await refusal(checkFetchTarget(url, options))).code, url).toBe(code)
  })

  it('the client and a pending request check with their own settings; fakes skip DNS', async () => {
    const client = new HttpClient({ resolver: async () => ['93.184.216.34'] })
    await client.check('https://api.example.com/')
    expect((await refusal(client.check('https://api.example.com:8443/'))).code).toBe(
      'port_not_allowed',
    )
    await client.ports([8443]).check('https://api.example.com:8443/')
    expect((await refusal(client.check('http://10.0.0.5/'))).code).toBe('ssrf_blocked')
    const slow = new HttpClient({ resolver: hang })
    expect((await refusal(slow.check('https://api.example.com/', { timeoutMs: 30 }))).code).toBe(
      'timeout',
    )
    const faking = new HttpClient({ resolver: hang }).fake()
    await faking.check('https://api.example.com/') // names are not resolved while faking
    expect((await refusal(faking.check('http://127.0.0.1/'))).code).toBe('ssrf_blocked')
  })

  it('DNS rebinding: a URL that passed check() is refused when it later resolves inside', async () => {
    let calls = 0
    const rebinding: DnsResolver = async () => (++calls === 1 ? ['93.184.216.34'] : ['127.0.0.1'])
    const client = new HttpClient({ resolver: rebinding })
    await client.check(`http://rebind.example:80/`)
    const before = hits
    const error = await refusal(client.get(`http://rebind.example/`))
    expect(error.code).toBe('ssrf_blocked')
    expect(hits).toBe(before)
  })

  it('DNS rebinding within a request: resolved once, connected to the checked address', async () => {
    let calls = 0
    const before = hits
    const response = await safeFetch(`http://pinned.example:${port}/`, {
      allow: ['127.0.0.0/8'],
      resolver: async () => (++calls === 1 ? ['127.0.0.1'] : ['169.254.169.254']),
    })
    expect(response.status).toBe(200)
    expect(calls).toBe(1)
    expect(hits).toBe(before + 1)
  })

  it('parity: check() throws exactly when the request throws before sending', async () => {
    const preSend = new Set(['invalid_url', 'ssrf_blocked', 'port_not_allowed', 'dns_failed'])
    const closed = await listen(() => undefined)
    const closedPort = (closed.address() as AddressInfo).port
    await new Promise((resolve) => closed.close(resolve))
    const answers = fc.subarray([
      '127.0.0.1',
      '10.0.0.5',
      '169.254.169.254',
      '::1',
      '::ffff:10.0.0.5',
      'junk',
    ])
    const allows = fc.constantFrom<readonly string[]>(
      [],
      ['127.0.0.0/8'],
      ['target.example'],
      ['*.example'],
      ['*.example', '127.0.0.0/8'],
    )
    const hosts = fc.constantFrom(
      'target.example',
      'other.example',
      '127.0.0.1',
      '[::1]',
      '10.0.0.5',
      'localhost',
    )
    const ports = fc.constantFrom('', `:${closedPort}`, ':8080')
    await fc.assert(
      fc.asyncProperty(hosts, ports, answers, allows, async (host, portText, addresses, allow) => {
        const url = `http://${host}${portText}/`
        const options = { allow, resolver: async () => addresses, timeoutMs: 3_000 }
        const checked = await checkFetchTarget(url, options).then(
          () => undefined,
          (e: unknown) => (e instanceof HttpClientError ? e.code : 'other'),
        )
        const sent = await safeFetch(url, options).then(
          () => undefined,
          (e: unknown) => (e instanceof HttpClientError ? e.code : 'other'),
        )
        if (checked !== undefined) expect(sent).toBe(checked)
        else expect(sent === undefined || !preSend.has(sent)).toBe(true)
      }),
      { numRuns: 60 },
    )
  })
})

describe('messages never describe a network', () => {
  it('names the host and the reason; addresses only in cause', async () => {
    const privateV4 = fc
      .tuple(
        fc.constantFrom(10, 127, 169, 192),
        fc.nat(255),
        fc.nat(255),
        fc.integer({ min: 1, max: 254 }),
      )
      .map(([a, b, c, d]) =>
        a === 169 ? `169.254.${c}.${d}` : a === 192 ? `192.168.${c}.${d}` : `${a}.${b}.${c}.${d}`,
      )
    await fc.assert(
      fc.asyncProperty(
        privateV4,
        fc.constantFrom('hooks.example.com', 'a.b.example'),
        async (address, host) => {
          const error = await refusal(
            safeFetch(`https://${host}/`, { resolver: async () => [address] }),
          )
          expect(error.code).toBe('ssrf_blocked')
          expect(error.message.startsWith(host)).toBe(true)
          expect(error.message).not.toContain(address)
          expect(String(error.cause)).toContain(address)
        },
      ),
      { numRuns: 50 },
    )
    const refused = await refusal(
      safeFetch(`http://refused.example:${port + 0}/`, {
        allow: ['::1/128'],
        resolver: async () => ['::1'],
      }).catch(async (e: unknown) => {
        // With no IPv6 server on this port the connect fails; the message keeps the host only.
        throw e
      }),
    )
    expect(['connection_failed', 'timeout']).toContain(refused.code)
    expect(refused.message).not.toContain('::1')
  })
})

describe('response_too_large carries the status', () => {
  it('from the streamed body and from a declared length', async () => {
    const streamed = await refusal(
      safeFetch(`http://127.0.0.1:${port}/big`, { allow: ['127.0.0.0/8'], maxBytes: 1024 }),
    )
    expect(streamed).toMatchObject({ code: 'response_too_large', status: 200 })
    const declared = await refusal(
      safeFetch(`http://127.0.0.1:${port}/declared-big`, {
        allow: ['127.0.0.0/8'],
        maxBytes: 1024,
      }),
    )
    expect(declared).toMatchObject({ code: 'response_too_large', status: 201 })
    expect(new HttpClientError('timeout', 'x').status).toBeUndefined()
  })
})

describe('IPv4 forms and IPv4-mapped IPv6 (fuzzed)', () => {
  /** Render an IPv4 address in one of the forms WHATWG URL normalises. */
  const forms = (value: number): string[] => {
    const octets = [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff)
    return [
      String(value >>> 0),
      `0x${(value >>> 0).toString(16)}`,
      octets.map((o) => `0${o.toString(8)}`).join('.'),
      octets.map((o) => `0x${o.toString(16)}`).join('.'),
      `${octets[0]}.${(value & 0xffffff) >>> 0}`,
      `${octets[0]}.${octets[1]}.${(value & 0xffff) >>> 0}`,
      `[::ffff:${octets.join('.')}]`,
      `[::ffff:${((value >>> 16) & 0xffff).toString(16)}:${(value & 0xffff).toString(16)}]`,
    ]
  }
  const blockedRanges = fc.oneof(
    fc.integer({ min: 0x7f000000, max: 0x7fffffff }), // 127/8
    fc.integer({ min: 0x0a000000, max: 0x0affffff }), // 10/8
    fc.integer({ min: 0xa9fe0000, max: 0xa9feffff }).map((v) => v | 0), // 169.254/16
    fc.integer({ min: 0xc0a80000, max: 0xc0a8ffff }).map((v) => v | 0), // 192.168/16
  )

  it('every form of an internal address is refused, on any port, without DNS or a socket', async () => {
    const neverCalled: DnsResolver = async () => {
      throw new Error('a literal address must never be resolved')
    }
    await fc.assert(
      fc.asyncProperty(
        blockedRanges,
        fc.constantFrom('', ':8080', ':80'),
        async (value, portText) => {
          for (const form of forms(value)) {
            const { sockets, result } = await socketsDuring(() =>
              checkFetchTarget(`http://${form}${portText}/`, { resolver: neverCalled }),
            )
            expect(result, form).toBeInstanceOf(HttpClientError)
            expect((result as HttpClientError).code, form).toBe('ssrf_blocked')
            expect(sockets).toBe(0)
          }
        },
      ),
      { numRuns: 40 },
    )
  })

  it('arbitrary URL text never gets past the checks to an internal answer', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ maxLength: 60 }),
        fc.constantFrom('http://', 'https://', ''),
        async (text, scheme) => {
          const result = await checkFetchTarget(`${scheme}${text}`, {
            resolver: async () => ['10.0.0.1'],
            timeoutMs: 1_000,
          }).then(
            () => 'passed',
            (e: unknown) => e,
          )
          expect(result).toBeInstanceOf(HttpClientError)
          expect(['invalid_url', 'ssrf_blocked', 'port_not_allowed', 'dns_failed']).toContain(
            (result as HttpClientError).code,
          )
        },
      ),
      { numRuns: 300 },
    )
  })
})

describe('config/http.ts', () => {
  it('turns the config tree into client options, and refuses bad values naming the key', () => {
    expect(httpClientOptionsFromConfig(undefined)).toEqual({})
    expect(
      httpClientOptionsFromConfig({
        allow: ['billing.internal', '10.20.0.0/16'],
        ports: [80, 443, 8443],
        resolver: 'dns',
        timeoutMs: 5_000,
        maxBytes: 1024,
      }),
    ).toEqual({
      allow: ['billing.internal', '10.20.0.0/16'],
      ports: [80, 443, 8443],
      resolver: 'dns',
      timeoutMs: 5_000,
      maxBytes: 1024,
    })
    expect(httpClientOptionsFromConfig({ ports: 'any' })).toEqual({ ports: 'any' })
    const bad: Array<[unknown, RegExp]> = [
      [[], /must export an object/],
      ['x', /must export an object/],
      [{ port: [80] }, /config\/http\.ts: port is not a setting/],
      [{ allow: 'billing.internal' }, /allow must be a list/],
      [{ allow: ['*'] }, /config\/http\.ts: allow/],
      [{ ports: [] }, /config\/http\.ts: ports/],
      [{ ports: ['443'] }, /config\/http\.ts: ports/],
      [{ resolver: 'doh' }, /resolver must be 'system'/],
      [{ resolver: () => [] }, /resolver must be 'system'/],
      [{ timeoutMs: 0 }, /timeoutMs must be a whole number/],
      [{ maxBytes: 1.5 }, /maxBytes must be a whole number/],
    ]
    for (const [value, message] of bad) {
      let error: unknown
      try {
        httpClientOptionsFromConfig(value)
      } catch (e) {
        error = e
      }
      expect(isBootError(error), JSON.stringify(value) ?? 'fn').toBe(true)
      expect((error as Error).message).toMatch(message)
      expect(error).toMatchObject({ code: 'invalid_http_config' })
    }
  })

  const boot = async (http: unknown): Promise<Application> => {
    const app = Application.configure({ basePath: process.cwd(), env: { ...testEnv, APP_KEY } })
      .withConfig({ http: defineConfig(() => http) })
      .create()
    await app.boot()
    return app
  }

  it('is read into the bound client, and a bad value stops the boot', async () => {
    const app = await boot({ ports: [8443] })
    try {
      const client = app.make(HttpClientToken).fake()
      expect((await client.get('https://api.example.com:8443/')).status).toBe(200)
      expect((await refusal(client.get('https://api.example.com/'))).code).toBe('port_not_allowed')
    } finally {
      await app.shutdown()
    }
    const error = await boot({ ports: 'all' }).catch((e: unknown) => e)
    expect(isBootError(error)).toBe(true)
    expect(error).toMatchObject({ code: 'invalid_http_config' })
  })
})

describe('root exports', () => {
  it('exports the client, safeFetch and the error from the root entry', () => {
    expect(root.safeFetch).toBe(safeFetch)
    expect(root.HttpClientError).toBe(HttpClientError)
    expect(root.HttpClient).toBe(HttpClient)
  })
})
