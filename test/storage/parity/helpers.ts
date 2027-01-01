/** Shared helpers for the RFC-0048 storage parity tests. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StorageDisk } from '../../../src/contracts/index.ts'
import { createLocalDisk } from '../../../src/storage/local-disk.ts'
import { createMemoryDisk } from '../../../src/storage/memory-disk.ts'

export const SECRET: string = 's'.repeat(32) // trufflehog:ignore

const folders: string[] = []

/** A fresh temporary folder, removed by {@link cleanup}. */
export function tempFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sv-storage-parity-'))
  folders.push(dir)
  return dir
}

export function cleanup(): void {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text()
}

/**
 * A disk with only the contract's required members (no natives), over a memory disk: proves the
 * generic fallbacks work for an add-on disk that implements nothing optional.
 */
export function minimalDisk(name = 'minimal'): StorageDisk {
  const inner = createMemoryDisk({ name, signingSecret: SECRET })
  return {
    name,
    put: (k, b, o) => inner.put(k, b, o),
    get: (k) => inner.get(k),
    exists: (k) => inner.exists(k),
    stat: (k) => inner.stat(k),
    delete: (k) => inner.delete(k),
    list: (p, o) => inner.list(p, o),
    url: (k) => inner.url(k),
    temporaryUrl: (k, o) => inner.temporaryUrl(k, o),
  }
}

/** The disks every operation test runs on. */
export const DISKS: readonly (readonly [string, () => StorageDisk])[] = [
  ['memory', () => createMemoryDisk({ name: 'm', signingSecret: SECRET })],
  ['local', () => createLocalDisk({ name: 'l', root: tempFolder(), signingSecret: SECRET })],
  ['minimal (fallbacks only)', () => minimalDisk()],
]
