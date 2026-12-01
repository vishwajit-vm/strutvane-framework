/**
 * Mail addresses: strict parsing, so that what the app means is exactly what the server gets.
 *
 * **Why so strict?** An address ends up in two places: a header (`To: Ada <ada@example.com>`) and
 * an SMTP command (`RCPT TO:<ada@example.com>`). Every lenient feature of RFC 5322 (comments,
 * quoted local parts, groups, `Name <addr>` strings, source routes) is a way to make those two
 * disagree, or to smuggle a second recipient or a command (`a@b.c>\r\nRCPT TO:<x@evil>`). So:
 *
 * - a string is a **bare address** only (`ada@example.com`); a display name comes as an object
 *   (`{ address, name }`), never parsed out of a string;
 * - the local part is an RFC 5322 dot-atom in ASCII (no quotes, spaces, `<`, `>`, `@`, `,` or
 *   control characters), at most 64 octets;
 * - the domain is a hostname (internationalised domains are converted to punycode), at most 253
 *   octets; address literals (`[127.0.0.1]`) are refused;
 * - the whole address is at most 254 octets (RFC 5321's path limit).
 *
 * Non-ASCII local parts need the SMTPUTF8 extension, which is not supported yet: they are refused
 * with a hint instead of being mangled.
 *
 * @module
 */
import { domainToASCII } from 'node:url'
import { invalidMessage } from './errors.ts'

/**
 * One validated address. `address` is safe for headers and SMTP commands as it is.
 *
 * @example
 * const from: MailAddress = { address: 'hello@example.com', name: 'Example' }
 */
export interface MailAddress {
  readonly address: string
  readonly name?: string
}

/**
 * What the API accepts for one address: a bare address, `{ address, name }`, or anything with an
 * `email` (a user record: `{ email, name }`).
 *
 * @example
 * const input: AddressInput = { email: 'ada@example.com', name: 'Ada' }
 */
export type AddressInput =
  | string
  | { readonly address: string; readonly name?: string | null | undefined }
  | { readonly email: string; readonly name?: string | null | undefined }

/**
 * One address or a list of them.
 *
 * @example
 * const to: Recipients = ['ada@example.com', { email: 'alan@example.com', name: 'Alan' }]
 */
export type Recipients = AddressInput | readonly AddressInput[]

/** RFC 5322 `atext`. */
const ATEXT = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const MAX_ADDRESS = 254
const MAX_LOCAL = 64
const MAX_DOMAIN = 253
/** Display names longer than this are refused: they are never legitimate and bloat headers. */
export const MAX_DISPLAY_NAME = 256

/**
 * Whether `value` is an address this module accepts (see the module docs).
 *
 * @example
 * isValidAddress('ada@example.com') // true
 * isValidAddress('Ada <ada@example.com>') // false: names come as { address, name }
 */
export function isValidAddress(value: string): boolean {
  return checkAddress(value) === undefined
}

/**
 * Validate one address and return it normalised (the domain in lowercase punycode).
 * `field` names the place in errors (`to[0]`, `from`), never the value.
 *
 * @example
 * parseAddress({ email: 'ada@Exämple.com', name: 'Ada' }, 'to[0]')
 * // { address: 'ada@xn--exmple-cua.com', name: 'Ada' }
 */
export function parseAddress(input: AddressInput, field: string): MailAddress {
  const { address, name } = unpack(input, field)
  const problem = checkAddress(address)
  if (problem !== undefined)
    throw invalidMessage('invalid_address', `${field}: ${problem}`, { field })
  const at = address.lastIndexOf('@')
  const domain = domainToASCII(address.slice(at + 1))
  const normalised = `${address.slice(0, at)}@${domain}`
  if (name === undefined || name === null || name === '')
    return Object.freeze({ address: normalised })
  checkDisplayName(name, field)
  return Object.freeze({ address: normalised, name })
}

/**
 * Validate one address or a list. `field` is the list's name; items are reported as `field[i]`.
 *
 * @example
 * parseAddresses(['a@example.com', 'b@example.com'], 'to') // two MailAddress values
 */
export function parseAddresses(input: Recipients | undefined, field: string): MailAddress[] {
  if (input === undefined) return []
  const list: readonly AddressInput[] = Array.isArray(input) ? input : [input as AddressInput]
  return list.map((item, index) => parseAddress(item, `${field}[${index}]`))
}

/**
 * Check a display name: no line breaks or other control characters, at most
 * {@link MAX_DISPLAY_NAME} characters.
 *
 * @example
 * checkDisplayName('Ada Lovelace', 'from') // ok
 */
export function checkDisplayName(name: string, field: string): void {
  if (/[\r\n\0]/.test(name))
    throw invalidMessage(
      'header_injection',
      `${field}: the display name contains a line break. Line breaks are never allowed in headers; remove them from the name.`,
      { field },
    )
  // biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point
  if (/[\u0001-\u001f\u007f]/.test(name))
    throw invalidMessage(
      'invalid_header',
      `${field}: the display name contains a control character. Remove it from the name.`,
      { field },
    )
  if (name.length > MAX_DISPLAY_NAME)
    throw invalidMessage(
      'invalid_header',
      `${field}: the display name is longer than ${MAX_DISPLAY_NAME} characters.`,
      { field },
    )
}

/** The address string and name out of any accepted input shape. */
function unpack(
  input: AddressInput,
  field: string,
): { readonly address: string; readonly name: string | null | undefined } {
  if (typeof input === 'string') return { address: input, name: undefined }
  if (typeof input === 'object' && input !== null) {
    const record = input as { address?: unknown; email?: unknown; name?: unknown }
    const address = typeof record.address === 'string' ? record.address : record.email
    const name = record.name
    if (
      typeof address === 'string' &&
      (name === undefined || name === null || typeof name === 'string')
    )
      return { address, name }
  }
  throw invalidMessage(
    'invalid_address',
    `${field}: expected an address string, { address, name } or { email, name }.`,
    { field },
  )
}

/** `undefined` when valid, else what is wrong (no echo of the value: it is personal data). */
function checkAddress(value: string): string | undefined {
  if (/[\r\n\0]/.test(value)) return 'the address contains a line break.'
  if (value.length === 0) return 'the address is empty.'
  const at = value.indexOf('@')
  if (at === -1 || at !== value.lastIndexOf('@'))
    return 'expected exactly one "@" (a bare address such as ada@example.com; give the name separately as { address, name }).'
  const local = value.slice(0, at)
  const domainPart = value.slice(at + 1)
  if (/[^\x21-\x7e]/.test(local))
    // biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point
    return /[^\x00-\x7f]/.test(local)
      ? 'non-ASCII characters before the "@" need SMTPUTF8, which is not supported yet.'
      : 'the part before the "@" contains spaces or control characters.'
  if (local.length === 0 || local.length > MAX_LOCAL)
    return `the part before the "@" must be 1 to ${MAX_LOCAL} characters.`
  if (!local.split('.').every((atom) => ATEXT.test(atom)))
    return 'the part before the "@" is not a plain dot-atom (no quotes, brackets, commas or double dots).'
  if (domainPart.startsWith('['))
    return 'address literals such as [127.0.0.1] are not accepted; use a domain name.'
  // biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point
  if (/[\s\0-\x1f\x7f]/.test(domainPart)) return 'the domain contains spaces or control characters.'
  const domain = domainToASCII(domainPart)
  if (domain === '' || domain.length > MAX_DOMAIN) return 'the domain is not a valid host name.'
  const labels = domain.split('.')
  if (!labels.every((label) => LABEL.test(label))) return 'the domain is not a valid host name.'
  if (/^\d+$/.test(labels[labels.length - 1] ?? ''))
    return 'the domain looks like an IP address; use a domain name.'
  if (local.length + 1 + domain.length > MAX_ADDRESS)
    return `the address is longer than ${MAX_ADDRESS} characters.`
  return undefined
}
