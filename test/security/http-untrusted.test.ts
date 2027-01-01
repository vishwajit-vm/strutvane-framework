/**
 * RFC-0042 N1: `untrusted()` for user-supplied URLs on the client and the `Http` facade, and the
 * client's independence from environment proxies.
 *
 * - `untrusted()` drops the client's allow list (in an app, `config/http.ts` `allow`), goes back
 *   to the default ports and resolves with `'dns'` (a function resolver given to the client is
 *   kept). `allow()` / `ports()` after it add only what the request names; before it they are
 *   dropped. Refusals send nothing: a local server counts its hits.
 * - `node:dns/promises` is replaced here so the two resolvers give different, recognisable
 *   answers without the network: the OS lookup answers loopback, the DNS servers a public
 *   address. Which answer a check sees tells which resolver it used.
 * - `HTTP_PROXY` / `HTTPS_PROXY` / `NODE_USE_ENV_PROXY`, and a global agent that uses a proxy,
 *   never route `safeFetch` or the client through a proxy: every request opens its own socket to
 *   the checked address (a proxy would resolve the name itself, after the check).
 */
import http, { createServer, type Server } from 'node:http'
import {
  type AddressInfo,
  createServer as createTcpServer,
  type Server as TcpServer,
} from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HttpClient } from '../../src/security/http.ts'
import { type DnsResolver, HttpClientError, safeFetch } from '../../src/security/http-client.ts'

const dnsCalls = vi.hoisted(() => ({ lookup: [] as string[], servers: [] as string[] }))

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  class StubResolver {
    setServers(): void {}
    cancel(): void {}
    resolve4(hostname: string): Promise<string[]> {
      dnsCalls.servers.push(hostname)
      return Promise.resolve(['93.184.216.34'])
    }
    resolve6(): Promise<string[]> {
      return Promise.reject(Object.assign(new Error('no AAAA'), { code: 'ENODATA' }))
    }
  }
  return {
    ...actual,
    Resolver: StubResolver,
    lookup: (hostname: string) => {
      dnsCalls.lookup.push(hostname)
      return Promise.resolve([{ address: '127.0.0.1', family: 4 }])
    },
  }
})

let server: Server
let port = 0
let hits = 0

beforeAll(async () => {
  server = createServer((_request, response) => {
    hits++
    response.end('ok')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

beforeEach(() => {
  dnsCalls.lookup.length = 0
  dnsCalls.servers.length = 0
})

async function refusal(promise: Promise<unknown>): Promise<HttpClientError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(HttpClientError)
  return error as HttpClientError
}

const loopback: DnsResolver = async () => ['127.0.0.1']

describe('untrusted(): a request to a user-supplied URL', () => {
  it("drops the client's allow list: hosts and ranges the app allows are refused, nothing sent", async () => {
    const client = new HttpClient({
      allow: ['billing.internal', '127.0.0.0/8'],
      resolver: loopback,
    })
    const before = hits
    expect((await client.get(`http://billing.internal:${port}/`)).status).toBe(200)
    expect((await client.get(`http://127.0.0.1:${port}/`)).status).toBe(200)
    expect(hits).toBe(before + 2)
    for (const url of [`http://billing.internal:${port}/`, `http://127.0.0.1:${port}/`]) {
      expect((await refusal(client.untrusted().get(url))).code, url).toBe('ssrf_blocked')
      expect((await refusal(client.untrusted().check(url))).code, url).toBe('ssrf_blocked')
    }
    expect(hits).toBe(before + 2)
  })

  it("goes back to the default ports, whatever the client's list", async () => {
    const client = new HttpClient({ ports: [8443] }).fake()
    expect((await client.get('https://api.example.com:8443/')).status).toBe(200)
    expect((await refusal(client.untrusted().get('https://api.example.com:8443/'))).code).toBe(
      'port_not_allowed',
    )
    expect((await client.untrusted().get('https://api.example.com/')).status).toBe(200)
    expect(client.recorded()).toHaveLength(2)
  })

  it('allow() and ports() after it add only what the request names; before it they are dropped', async () => {
    const client = new HttpClient({ resolver: loopback })
    const url = `http://127.0.0.1:${port}/`
    expect((await refusal(client.allow(['127.0.0.0/8']).untrusted().get(url))).code).toBe(
      'ssrf_blocked',
    )
    expect((await client.untrusted().allow(['127.0.0.0/8']).get(url)).status).toBe(200)
    const faked = new HttpClient().fake()
    expect(
      (await refusal(faked.ports([8443]).untrusted().get('https://api.example.com:8443/'))).code,
    ).toBe('port_not_allowed')
    expect(
      (await faked.untrusted().ports([8443]).get('https://api.example.com:8443/')).status,
    ).toBe(200)
  })

  it("resolves with 'dns' (DNS servers), not the OS lookup, for a client on the default resolver", async () => {
    const client = new HttpClient()
    // The OS lookup (stubbed) answers loopback: refused.
    expect((await refusal(client.check('http://hooks.example/'))).code).toBe('ssrf_blocked')
    expect(dnsCalls.lookup).toEqual(['hooks.example'])
    // untrusted() asks the DNS servers (stubbed: a public address): passes, no OS lookup.
    dnsCalls.lookup.length = 0
    await client.untrusted().check('http://hooks.example/')
    expect(dnsCalls.servers).toEqual(['hooks.example'])
    expect(dnsCalls.lookup).toEqual([])
    // Also for a client configured with resolver: 'system'.
    dnsCalls.servers.length = 0
    await new HttpClient({ resolver: 'system' }).untrusted().check('http://hooks.example/')
    expect(dnsCalls.servers).toEqual(['hooks.example'])
    expect(dnsCalls.lookup).toEqual([])
  })

  it('keeps a function resolver given to the client (it already receives the deadline signal)', async () => {
    const seen: string[] = []
    const client = new HttpClient({
      resolver: async (host) => {
        seen.push(host)
        return ['93.184.216.34']
      },
    })
    await client.untrusted().check('https://hooks.example/')
    expect(seen).toEqual(['hooks.example'])
    expect(dnsCalls.servers).toEqual([])
  })

  it('is the same request builder on the client and on a pending request', async () => {
    const client = new HttpClient({ allow: ['127.0.0.0/8'] })
    const url = `http://127.0.0.1:${port}/`
    expect((await refusal(client.untrusted().get(url))).code).toBe('ssrf_blocked')
    expect((await refusal(client.timeout(2_000).untrusted().get(url))).code).toBe('ssrf_blocked')
  })
})

describe('environment proxies never apply', () => {
  const PROXY_KEYS = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'NO_PROXY',
    'no_proxy',
    'NODE_USE_ENV_PROXY',
  ] as const
  let proxy: TcpServer
  let proxyConnections = 0
  const saved = new Map<string, string | undefined>()
  let savedAgent: http.Agent

  beforeAll(async () => {
    proxy = createTcpServer((socket) => {
      proxyConnections++
      socket.destroy()
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    for (const key of PROXY_KEYS) saved.set(key, process.env[key])
    const values: Record<(typeof PROXY_KEYS)[number], string> = {
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      NO_PROXY: '',
      no_proxy: '',
      NODE_USE_ENV_PROXY: '1',
    }
    for (const key of PROXY_KEYS) process.env[key] = values[key]
    // What NODE_USE_ENV_PROXY=1 does at start-up on Node versions that support it: a global
    // agent that sends requests through the proxy. Older versions ignore `proxyEnv`.
    savedAgent = http.globalAgent
    http.globalAgent = new http.Agent({ proxyEnv: { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl } })
  })

  afterAll(async () => {
    http.globalAgent.destroy()
    http.globalAgent = savedAgent
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await new Promise((resolve) => proxy.close(resolve))
  })

  it('safeFetch and the client connect straight to the checked address', async () => {
    const before = hits
    const url = `http://127.0.0.1:${port}/`
    expect((await safeFetch(url, { allow: ['127.0.0.0/8'] })).status).toBe(200)
    expect(
      (
        await safeFetch(`http://svc.internal:${port}/`, {
          allow: ['svc.internal'],
          resolver: loopback,
        })
      ).status,
    ).toBe(200)
    expect((await new HttpClient({ allow: ['127.0.0.0/8'] }).get(url)).status).toBe(200)
    expect((await new HttpClient().untrusted().allow(['127.0.0.0/8']).get(url)).status).toBe(200)
    expect(hits).toBe(before + 4)
    expect(proxyConnections).toBe(0)
  })
})
