/**
 * Which query parameters a MySQL/MariaDB connection URL (`DB_URL`, `DB_MIGRATION_URL`, with any
 * connection's prefix) may carry. MySQL/MariaDB only; the PostgreSQL path never calls this module.
 *
 * **Why an allowlist.** mysql2 reads every URL parameter as a connection option (JSON-parsed when it
 * can be) and applies it wherever the framework left the option unset or falsy, so a parameter
 * could change how the connection signs in, what it logs or how statements are sent, out of sight
 * of the settings the framework checks and `security:check` reports. Only parameters with no such
 * effect are accepted; every other one, including any option a later mysql2 adds, is refused with
 * a problem naming it and where its setting lives instead.
 *
 * | Accepted | Why |
 * |---|---|
 * | `connectTimeout` | how long to wait for the server to answer; changes nothing once connected |
 * | `socketPath` | where to connect: decides whether the server counts as this machine (`config.ts`) |
 * | `sslmode`, `ssl-mode`, `ssl` | taken out of the URL and checked as the TLS mode (`config.ts`); other `ssl*` parameters are refused there |
 *
 * @module
 */
import type { EnvProblem } from '../core/index.ts'

/**
 * Accepted parameter names, exactly as mysql2 spells them: mysql2 matches option names exactly, and
 * reports any other spelling on the console, outside the app's logger.
 */
const ALLOWED: ReadonlySet<string> = new Set(['connectTimeout', 'socketPath'])

/** Where a refused parameter's setting lives instead, by lower-case name. */
function insteadOf(name: string, key: (name: string) => string): string {
  switch (name) {
    case 'allowpublickeyretrieval':
    case 'serverpublickey':
      return `set ${key('SERVER_PUBLIC_KEY')} (the server's public key file) or ${key('ALLOW_PUBLIC_KEY_RETRIEVAL')}=true instead`
    case 'timezone':
    case 'charset':
      return 'the framework sets it on every connection (UTC, utf8mb4); remove it'
    default:
      return 'MySQL connection URLs accept only connectTimeout, socketPath and the TLS mode; remove it'
  }
}

/**
 * Push a problem for every query parameter of `url` (named `urlKey`) that is not on the allowlist.
 * TLS parameters (`ssl…`) are left to the TLS check. A URL that doesn't parse is left to the URL
 * check.
 *
 * @example
 * refuseMysqlUrlParams('mysql://app@db/app?debug=true', 'DB_URL', (n) => `DB_${n}`, problems)
 * // problems: [{ key: 'DB_URL', message: 'has a "debug" parameter; …' }]
 */
export function refuseMysqlUrlParams(
  url: string,
  urlKey: string,
  key: (name: string) => string,
  problems: EnvProblem[],
): void {
  if (!URL.canParse(url)) return
  for (const name of new Set(new URL(url).searchParams.keys())) {
    const lower = name.toLowerCase()
    if (ALLOWED.has(name) || lower.startsWith('ssl')) continue
    problems.push({ key: urlKey, message: `has a "${name}" parameter; ${insteadOf(lower, key)}` })
  }
}
