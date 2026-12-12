/**
 * Is a database host this machine? Shared by the settings (TLS rules) and the PostgreSQL driver
 * (whether an unencrypted CancelRequest stays on this machine). A leaf module: it imports nothing,
 * so the driver can use it without importing the settings module that imports the driver.
 *
 * @module
 */

/** Hosts that are this machine: plaintext never leaves it. */
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\]|0:0:0:0:0:0:0:1)$/i

/**
 * Is `host` this machine (`localhost`, `127.x.x.x`, `::1`)? A Docker service name such as `db`
 * is not: it is reached over a network.
 *
 * @example
 * isLoopbackHost('127.0.0.1') // true
 * isLoopbackHost('db.internal') // false
 */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.test(host.trim())
}
