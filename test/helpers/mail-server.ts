/**
 * Vitest global setup: throwaway Mailpit servers for the real-SMTP suites (`test/mail/*.mailpit.test.ts`).
 *
 * Three containers, each with a **unique name per run** (`<prefix>-mailpit-<kind>-<random>`, the
 * prefix from `STRUTVANE_TEST_CONTAINER_PREFIX`, default `strutvane-fw-test`), labelled
 * `strutvane.test=1`, bound to 127.0.0.1 on free ports and removed at the end by exact name with
 * their anonymous volumes (the same rules and helpers as `db-servers.ts`; ADR-0006: nothing
 * Docker-related is committed):
 *
 * | Kind | Mailpit flags | Used for |
 * |---|---|---|
 * | `plain` | any AUTH accepted, AUTH allowed without TLS, `--max-message-size 1` (MB) | plain sends, attachments, SIZE refusal, TLS-required refusals |
 * | `starttls` | a self-signed certificate for `localhost` (`sans:`), STARTTLS optional, any AUTH | STARTTLS, certificate verification, AUTH over TLS |
 * | `smtps` | the same certificate, implicit TLS only (`--smtp-require-tls`) | `smtps` / port-465 style |
 *
 * `STRUTVANE_TEST_DOCKER` (`auto`, `off`, `require`) and `CI` on Linux behave as in
 * `db-servers.ts`; `STRUTVANE_TEST_MAILPIT=off` skips only these servers.
 *
 * @module
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { connect, createServer } from 'node:net'
import { promisify } from 'node:util'
import type { TestProject } from 'vitest/node'
import {
  containerPrefix,
  dockerEnv,
  dockerMode,
  dockerRunArgs,
  mustStart,
  removeOwnContainer,
} from './db-servers.ts'

const run = promisify(execFile)
/** Pinned: the tests read Mailpit's API, whose shape can change between versions. */
export const MAILPIT_IMAGE = 'axllent/mailpit:v1.33'
const READY_TIMEOUT_MS = 120_000

/** One Mailpit server: its SMTP port and its HTTP API base URL. */
export interface MailpitServer {
  readonly smtpPort: number
  readonly api: string
}

/** The three servers, or why they aren't available. */
export type MailpitInfo =
  | {
      readonly plain: MailpitServer
      readonly starttls: MailpitServer
      readonly smtps: MailpitServer
    }
  | { readonly skipped: string }

declare module 'vitest' {
  export interface ProvidedContext {
    /** Throwaway Mailpit servers (plain, STARTTLS, implicit TLS). */
    mailpit: MailpitInfo
  }
}

const KINDS = {
  plain: [
    '--smtp-auth-accept-any',
    '--smtp-auth-allow-insecure',
    '--max-message-size',
    '1',
    '--smtp-disable-rdns',
  ],
  starttls: [
    '--smtp-tls-cert',
    'sans:localhost',
    '--smtp-tls-key',
    'sans:localhost',
    '--smtp-auth-accept-any',
    '--smtp-disable-rdns',
  ],
  smtps: [
    '--smtp-tls-cert',
    'sans:localhost',
    '--smtp-tls-key',
    'sans:localhost',
    '--smtp-require-tls',
    '--smtp-auth-accept-any',
    '--smtp-disable-rdns',
  ],
} as const

/** Start the servers (or record why not) and hand their ports to the test files. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const started: string[] = []
  const cleanup = async (): Promise<void> => {
    await Promise.all(started.map((name) => removeOwnContainer(name)))
  }
  const info = await startAll(started).catch(async (error: unknown) => {
    await cleanup()
    throw error
  })
  project.provide('mailpit', info)
  return cleanup
}

async function startAll(started: string[]): Promise<MailpitInfo> {
  const mode = dockerMode(process.env)
  const prefix = containerPrefix(process.env)
  if (mode === 'off') return { skipped: 'STRUTVANE_TEST_DOCKER=off' }
  if (process.env['STRUTVANE_TEST_MAILPIT'] === 'off')
    return { skipped: 'STRUTVANE_TEST_MAILPIT=off' }
  const strict = mustStart(mode, process.env, process.platform)
  const unusable = await dockerUnusable()
  if (unusable !== undefined) {
    if (strict) throw new Error(`${unusable}; the Mailpit suites must run here.`)
    return { skipped: unusable }
  }
  const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    const [plain, starttls, smtps] = await Promise.all(
      (['plain', 'starttls', 'smtps'] as const).map((kind) => {
        const name = `${prefix}-mailpit-${kind}-${suffix}`
        started.push(name)
        return startServer(name, KINDS[kind])
      }),
    )
    if (plain === undefined || starttls === undefined || smtps === undefined)
      throw new Error('a Mailpit server did not start')
    return { plain, starttls, smtps }
  } catch (error) {
    await Promise.all(started.splice(0).map((name) => removeOwnContainer(name)))
    if (strict) throw error
    return { skipped: `${MAILPIT_IMAGE} could not start: ${firstLine(error)}` }
  }
}

async function startServer(name: string, args: readonly string[]): Promise<MailpitServer> {
  const smtpPort = await freePort()
  const apiPort = await freePort()
  try {
    await run(
      'docker',
      dockerRunArgs({
        name,
        image: MAILPIT_IMAGE,
        ports: [`127.0.0.1:${smtpPort}:1025`, `127.0.0.1:${apiPort}:8025`],
        args,
      }),
      { timeout: 600_000, env: dockerEnv() },
    )
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr
    throw new Error(
      `docker run ${MAILPIT_IMAGE}: ${firstLine(typeof stderr === 'string' && stderr !== '' ? stderr : error)}`,
    )
  }
  const api = `http://127.0.0.1:${apiPort}`
  await waitUntilReady(api, smtpPort)
  return { smtpPort, api }
}

async function waitUntilReady(api: string, smtpPort: number): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${api}/readyz`)
      if (response.ok && (await smtpAnswers(smtpPort))) return
      last = new Error(`readyz answered ${response.status}`)
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(
    `Mailpit did not become ready within ${READY_TIMEOUT_MS / 1000}s: ${firstLine(last)}`,
  )
}

/** `true` once the SMTP port accepts a connection (the TLS-only server sends no plain greeting). */
function smtpAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(2000)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

async function dockerUnusable(): Promise<string | undefined> {
  try {
    const { stdout } = await run('docker', ['version', '--format', '{{.Server.Os}}'], {
      timeout: 60_000,
      env: dockerEnv(),
    })
    return stdout.trim() === 'linux' ? undefined : 'Docker does not run Linux containers here'
  } catch {
    return 'Docker is not available'
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return (message.split(/\r?\n/).find((line) => line.trim() !== '') ?? 'unknown error').trim()
}
