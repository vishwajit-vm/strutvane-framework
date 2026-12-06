/**
 * The Node adapter's slow-client and connection limits: a client trickling its headers or its
 * body is cut off after the configured time, extra headers are never parsed, connections beyond
 * the limit are closed at once, and the defaults, the validation and the config/env wiring.
 * Real sockets throughout; the limits are scaled down so each case takes about a second.
 */
import type { Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrateProject } from '../../src/runtime/migrations.ts'
import { loadProject } from '../../src/runtime/project.ts'
import { type RunningServer, serve } from '../../src/runtime/serve.ts'
import { appServerLimits, startServer } from '../../src/runtime/server.ts'
import {
  configuredServerLimits,
  DEFAULT_SERVER_LIMITS,
  resolveServerLimits,
  ServerLimitError,
} from '../../src/runtime/server-limits.ts'
import { makeProject, projectFiles } from './project-fixture.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function start(
  limits: Parameters<typeof serve>[1]['limits'],
  handler: Parameters<typeof serve>[0] = () => new Response('ok'),
): Promise<{ running: RunningServer; node: Server }> {
  let node: Server | undefined
  const running = await serve(handler, {
    port: 0,
    ...(limits === undefined ? {} : { limits }),
    prepare: (server) => {
      node = server
    },
  })
  cleanups.push(() => running.close({ graceMs: 0 }))
  if (node === undefined) throw new Error('prepare() was not called')
  return { running, node }
}

/** Open a socket and resolve once connected. */
function open(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => resolve(socket))
    socket.on('error', reject)
    cleanups.push(() => {
      socket.destroy()
    })
  })
}

/** Resolve with what the server sent and how long it took, once it closes the connection. */
function untilClosed(socket: Socket): Promise<{ data: string; ms: number }> {
  const started = Date.now()
  let data = ''
  socket.on('data', (chunk) => {
    data += chunk.toString()
  })
  return new Promise((resolve) => {
    socket.on('close', () => resolve({ data, ms: Date.now() - started }))
  })
}

/** Write one byte of `text` every `everyMs`, until the socket closes. */
function trickle(socket: Socket, text: string, everyMs: number): void {
  let index = 0
  const timer = setInterval(() => {
    if (socket.destroyed || socket.writableEnded) {
      clearInterval(timer)
      return
    }
    socket.write(text[index % text.length] ?? 'x')
    index += 1
  }, everyMs)
  socket.on('close', () => clearInterval(timer))
  cleanups.push(() => clearInterval(timer))
}

const fast = { headersTimeoutMs: 300, requestTimeoutMs: 600, timeoutCheckIntervalMs: 50 }

describe('serve(): slow clients', () => {
  it('cuts off a client that trickles its request headers', async () => {
    let handled = 0
    const { running } = await start(fast, () => {
      handled += 1
      return new Response('handled')
    })
    const socket = await open(running.port)
    const closed = untilClosed(socket)
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n')
    trickle(socket, 'X-Slow: aaaaaaaaaaaaaaaaaaaa\r\n', 20)
    // Node answers 408 or just closes, depending on where its parser was: either way it ends.
    const { data, ms } = await closed
    expect(data).not.toContain('handled')
    expect(handled).toBe(0)
    // Far below Node's own defaults (60 s for headers); generous for a loaded machine.
    expect(ms).toBeLessThan(10_000)
  }, 20_000)

  it('cuts off a client that trickles its request body', async () => {
    const { running } = await start(fast, async (request) => {
      await request.arrayBuffer().catch(() => undefined)
      return new Response('read')
    })
    const socket = await open(running.port)
    const closed = untilClosed(socket)
    socket.write(
      'POST / HTTP/1.1\r\nHost: localhost\r\nContent-Type: text/plain\r\nContent-Length: 100000\r\n\r\n',
    )
    trickle(socket, 'b', 20)
    const { data, ms } = await closed
    expect(data).not.toContain('read')
    expect(ms).toBeLessThan(10_000)
  }, 20_000)

  it('still serves a client that sends its request in time', async () => {
    const { running } = await start(fast)
    const response = await fetch(running.url)
    expect(await response.text()).toBe('ok')
  })
})

describe('serve(): headers and connections', () => {
  it('parses at most maxHeadersCount headers', async () => {
    const { running } = await start({ maxHeadersCount: 5 }, (request) => {
      let count = 0
      for (const _ of request.headers) count += 1
      return new Response(String(count))
    })
    const headers: Record<string, string> = {}
    for (let index = 0; index < 50; index += 1) headers[`x-extra-${String(index)}`] = 'v'
    const response = await fetch(running.url, { headers })
    expect(Number(await response.text())).toBeLessThanOrEqual(5)
  })

  it('closes connections beyond maxConnections at once', async () => {
    const { running } = await start({ maxConnections: 2 })
    await open(running.port)
    await open(running.port)
    // Give the server time to accept the first two before the third arrives.
    await new Promise((resolve) => setTimeout(resolve, 100))
    const third = await open(running.port)
    const closed = untilClosed(third)
    third.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
    const { data } = await closed
    expect(data).toBe('')
  })

  it('applies the defaults when nothing is configured', async () => {
    const { node } = await start(undefined)
    expect(node.headersTimeout).toBe(DEFAULT_SERVER_LIMITS.headersTimeoutMs)
    expect(node.requestTimeout).toBe(DEFAULT_SERVER_LIMITS.requestTimeoutMs)
    expect(node.maxHeadersCount).toBe(DEFAULT_SERVER_LIMITS.maxHeadersCount)
    expect(node.maxConnections).toBe(DEFAULT_SERVER_LIMITS.maxConnections)
    expect(DEFAULT_SERVER_LIMITS.headersTimeoutMs).toBeLessThanOrEqual(15_000)
  })

  it('0 turns a limit off', async () => {
    const { node } = await start({ maxConnections: 0, maxHeadersCount: 0, requestTimeoutMs: 0 })
    expect(node.maxHeadersCount).toBe(0)
    expect(node.requestTimeout).toBe(0)
    expect(node.maxConnections).not.toBe(0)
  })
})

describe('server limit settings', () => {
  it('refuses values that are not whole numbers, or headers slower than the request', () => {
    for (const bad of [
      { headersTimeoutMs: -1 },
      { requestTimeoutMs: 1.5 },
      { maxConnections: Number.NaN },
      { maxHeadersCount: '10' as unknown as number },
      { timeoutCheckIntervalMs: 0 },
      { headersTimeoutMs: 2_000, requestTimeoutMs: 1_000 },
      { headersTimeoutMs: 0 },
    ])
      expect(() => resolveServerLimits(bad), JSON.stringify(bad)).toThrow(ServerLimitError)
    expect(resolveServerLimits({ headersTimeoutMs: 0, requestTimeoutMs: 0 }).headersTimeoutMs).toBe(
      0,
    )
    expect(() =>
      serve(() => new Response(''), { port: 0, limits: { maxConnections: -5 } }),
    ).toThrow(/maxConnections/)
  })

  it('reads config first, then the SERVER_* variables, and names a bad variable', () => {
    const env: Record<string, string> = {
      SERVER_HEADERS_TIMEOUT_MS: ' 10000 ',
      SERVER_MAX_CONNECTIONS: '4096',
      SERVER_MAX_HEADERS: '',
    }
    expect(configuredServerLimits({ maxConnections: 50 }, (name) => env[name])).toEqual({
      headersTimeoutMs: 10_000,
      maxConnections: 50,
    })
    expect(() => configuredServerLimits(undefined, () => '10s')).toThrow(
      /SERVER_HEADERS_TIMEOUT_MS must be a whole number/,
    )
    expect(() => configuredServerLimits({ maxConnections: '9' }, () => undefined)).toThrow(
      /app\.server\.maxConnections/,
    )
  })

  it('appServerLimits turns a bad value into a boot error before the port opens', () => {
    const app = (env: Record<string, string>, server?: unknown) => ({
      configRepository: {
        has: (key: string) => key === 'app.server' && server !== undefined,
        get: () => server,
      },
      env: (name: string) => env[name],
    })
    expect(appServerLimits(app({ SERVER_MAX_CONNECTIONS: '10' }) as never)).toEqual({
      maxConnections: 10,
    })
    expect(appServerLimits(app({}, { requestTimeoutMs: 0, headersTimeoutMs: 0 }) as never)).toEqual(
      { requestTimeoutMs: 0, headersTimeoutMs: 0 },
    )
    expect(() => appServerLimits(app({ SERVER_REQUEST_TIMEOUT_MS: 'soon' }) as never)).toThrow(
      expect.objectContaining({ code: 'invalid_server_limit' }),
    )
    expect(() =>
      appServerLimits(
        app({ SERVER_HEADERS_TIMEOUT_MS: '9000', SERVER_REQUEST_TIMEOUT_MS: '10' }) as never,
      ),
    ).toThrow(expect.objectContaining({ code: 'invalid_server_limit' }))
  })
})

describe('startServer (strutvane.config.ts projects)', () => {
  it('stops a bad SERVER_* value with the same boot error, and shuts the project down', async () => {
    const p = await makeProject(projectFiles())
    cleanups.push(p.cleanup)
    await migrateProject(await loadProject(p.root, { dotenv: false }))
    vi.stubEnv('SERVER_MAX_CONNECTIONS', '4k')
    cleanups.push(() => {
      vi.unstubAllEnvs()
    })
    await expect(startServer({ root: p.root, port: 0, env: 'local' })).rejects.toMatchObject({
      name: 'BootError',
      code: 'invalid_server_limit',
      hint: expect.stringContaining('SERVER_MAX_CONNECTIONS'),
    })
  }, 60_000)
})
