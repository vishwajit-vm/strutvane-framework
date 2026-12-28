/**
 * MySQL sign-in without TLS (framework#70, RFC-0007 amendment 1): the two `.env` keys, what
 * reaches mysql2, and what `security:check` says. MySQL/MariaDB only; the PostgreSQL and SQLite
 * paths never call this module.
 *
 * **Why it exists.** MySQL 8's default sign-in, `caching_sha2_password`, needs the server's RSA
 * public key for a full sign-in (after a server restart, for a new account, and for every wrong
 * password) when the connection has no TLS. Since mysql2 3.26.0 (release notes, 2026-11-30) the
 * client no longer asks the server for that key over plain text unless it opts in: someone on the
 * network path could answer with their own key and recover the password. TLS or a socket avoids
 * the question; otherwise:
 *
 * | Key | Effect |
 * |---|---|
 * | `DB_SERVER_PUBLIC_KEY` | a PEM file with the server's RSA public key (pinned): the password is encrypted with it, and the server is never asked |
 * | `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` | `true` lets mysql2 ask the server for the key; off by default; for a server on this machine or a network you trust |
 *
 * Both keys exist with every connection's prefix (`DB_REPORTS_…`) and are read from `.env` only.
 * A failed sign-in is classified as `database_public_key_required` in `connection-errors.ts`; a
 * URL can't set either (`mysql-url.ts`).
 *
 * @module
 */
import { createPublicKey } from 'node:crypto'
import type { EnvProblem, EnvSource } from '../core/index.ts'
import type { MysqlPoolOptions } from './db/mysql-driver.ts'
import { fileOf, flag } from './env-values.ts'

/**
 * The resolved values of the two keys, part of `DatabaseSettings` for MySQL/MariaDB.
 *
 * @example
 * const signIn: MysqlPublicKeySettings = { allowPublicKeyRetrieval: true }
 */
export interface MysqlPublicKeySettings {
  /**
   * The server's RSA public key, PEM (read from `DB_SERVER_PUBLIC_KEY`). A public key, not a
   * secret.
   */
  readonly serverPublicKey?: string
  /**
   * `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true`: mysql2 may ask the server for its key over a connection
   * without TLS. Absent means off.
   */
  readonly allowPublicKeyRetrieval?: boolean
}

/**
 * `DB_SERVER_PUBLIC_KEY`: at most 16 KiB, in bytes (a 16384-bit RSA public key in PEM is under
 * 3 KiB). Checked by {@link fileOf} before the file is read.
 */
const PUBLIC_KEY_FILE_LIMITS = { what: 'server public key', maxBytes: 16_384 } as const

/**
 * Read `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` and `DB_SERVER_PUBLIC_KEY` (with the connection's prefix,
 * through `key`). Problems are pushed, naming the key, never the file's text.
 *
 * @example
 * readMysqlPublicKey(env, (name) => `DB_${name}`, root, problems)
 * // { allowPublicKeyRetrieval: true }
 */
export function readMysqlPublicKey(
  env: EnvSource,
  key: (name: string) => string,
  root: string,
  problems: EnvProblem[],
): MysqlPublicKeySettings {
  const allow = flag(env, key('ALLOW_PUBLIC_KEY_RETRIEVAL'), problems)
  const keyName = key('SERVER_PUBLIC_KEY')
  const file = fileOf(env, keyName, root, PUBLIC_KEY_FILE_LIMITS, problems)
  const problem = file === undefined ? undefined : publicKeyProblem(file.text)
  if (file !== undefined && problem !== undefined)
    problems.push({ key: keyName, message: `${file.path} ${problem}` })
  return {
    ...(file !== undefined && problem === undefined ? { serverPublicKey: file.text } : {}),
    ...(allow ? { allowPublicKeyRetrieval: true } : {}),
  }
}

/**
 * The mysql2 options for the settings: a pinned key as is, and retrieval only when the key said
 * true (mysql2 keeps it off by default, so nothing is passed otherwise).
 *
 * @example
 * mysqlPublicKeyOptions({ allowPublicKeyRetrieval: true }) // { allowPublicKeyRetrieval: true }
 */
export function mysqlPublicKeyOptions(
  settings: MysqlPublicKeySettings,
): Pick<MysqlPoolOptions, 'serverPublicKey' | 'allowPublicKeyRetrieval'> {
  return {
    ...(settings.serverPublicKey !== undefined
      ? { serverPublicKey: settings.serverPublicKey }
      : {}),
    ...(settings.allowPublicKeyRetrieval === true ? { allowPublicKeyRetrieval: true } : {}),
  }
}

/**
 * The sentence `security:check` adds to its finding about plaintext to another machine when
 * retrieval is on, else `''`. A non-empty note turns that finding into a failure, in any
 * environment and even with `DB_UNSAFE_NO_TLS` (see `tlsReport`): over plaintext, someone on the
 * path can swap the key and recover the password.
 *
 * @example
 * publicKeyRetrievalNote({ allowPublicKeyRetrieval: true }, 'DB_')
 * // ' DB_ALLOW_PUBLIC_KEY_RETRIEVAL is on: …'
 */
export function publicKeyRetrievalNote(settings: MysqlPublicKeySettings, prefix: string): string {
  return settings.allowPublicKeyRetrieval === true
    ? ` ${prefix}ALLOW_PUBLIC_KEY_RETRIEVAL is on, which is only safe for a server on this machine or a network you trust: turn it off and use verify-full or ${prefix}SERVER_PUBLIC_KEY.`
    : ''
}

/**
 * What is wrong with a public key file's text, or `undefined` when it is an RSA public key in PEM
 * (`BEGIN PUBLIC KEY`, or PKCS#1 `BEGIN RSA PUBLIC KEY`). A private key is refused rather than
 * turned into its public half: it must never sit in the app's files.
 *
 * @example
 * publicKeyProblem('hello') // 'is not a PEM public key (…)'
 */
export function publicKeyProblem(text: string): string | undefined {
  // The size (in bytes) is bounded before reading, by fileOf.
  if (text.includes('PRIVATE KEY-----'))
    return "holds a private key: give the server's public key (public_key.pem) and keep the private key on the server"
  if (!/-----BEGIN (?:RSA )?PUBLIC KEY-----/.test(text))
    return 'is not a PEM public key (it must contain -----BEGIN PUBLIC KEY-----)'
  let type: string | undefined
  try {
    type = createPublicKey({ key: text, format: 'pem' }).asymmetricKeyType
  } catch {
    return 'is not a valid PEM public key'
  }
  return type === 'rsa'
    ? undefined
    : `holds a ${type ?? 'non-RSA'} key; MySQL needs the server's RSA public key`
}
