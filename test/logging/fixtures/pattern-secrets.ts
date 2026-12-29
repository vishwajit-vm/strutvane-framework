/**
 * One sample secret per built-in pattern rule, and the part of it that must never be logged.
 * Shared by the rule tripwires (`redact.test.ts`) and the truncation-boundary class tests
 * (`redact-boundary.test.ts`), so a new rule is covered by both as soon as it is added here (the
 * `Record<PatternRule, …>` type makes a missing rule a compile error).
 *
 * Fake API keys are assembled at runtime from prefix + body, so no secret-shaped literal ever sits
 * in the source: secret scanners (GitHub push protection and others) would rightly flag one.
 */
import type { PatternRule } from '../../../src/logging/redact.ts'

const fakeKey = (prefix: string, body: string): string => `${prefix}${body}`

/** A fake Stripe live key (never a real one). */
export const FAKE_STRIPE_KEY: string = fakeKey('sk_live_', '51HxAbCdEfGh12345678')

/** A sample secret that each rule must hide, written as it appears in free text. */
export const SECRETS: Readonly<Record<PatternRule, string>> = {
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJlLXZhbHVl',
  // Shorter than the bare-word rules' 8 characters: only the header rule can hide it.
  authorizationHeader: 'Proxy-Authorization: Token hdrS3c7',
  bearer: 'Bearer abcdefghijklmnop1234',
  basicAuth: 'Basic YXBwOmJhc2ljU2VjcmV0OQ==', // trufflehog:ignore
  tokenAuth: 'Token tkSecretValue9Zq81',
  urlCredentials: 'postgres://app:hunter2secret@db:5432/main', // trufflehog:ignore
  privateKey: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
  pan: '4111 1111 1111 1111',
  queryString: 'https://app.test/callback?code=q7Zr4Ns9Kp2&state=1',
  apiKey: FAKE_STRIPE_KEY,
  webhook: 'https://hooks.slack.com/services/T0000/B0000/WhSecretValue9Zq',
  keyValue: 'host=db user=app password=kvSecretValue9',
}

/** The secret part of each sample: what a working rule removes. */
export const LEAK: Readonly<Record<PatternRule, string>> = {
  jwt: 'c2lnbmF0dXJlLXZhbHVl',
  authorizationHeader: 'hdrS3c7',
  bearer: 'abcdefghijklmnop1234',
  basicAuth: 'YXBwOmJhc2ljU2VjcmV0OQ==',
  tokenAuth: 'tkSecretValue9Zq81',
  urlCredentials: 'hunter2secret',
  queryString: 'q7Zr4Ns9Kp2',
  apiKey: FAKE_STRIPE_KEY,
  privateKey: 'MIIEowIBAAKCAQEA',
  pan: '4111 1111 1111 1111',
  webhook: 'WhSecretValue9Zq',
  keyValue: 'kvSecretValue9',
}

/** Every built-in rule, in a stable order. */
export const RULES: readonly PatternRule[] = Object.keys(SECRETS) as PatternRule[]
