#!/usr/bin/env node
/**
 * `strutvane-cli` executable. The `strutvane` launcher delegates here; it can also be run
 * directly. All logic lives in `main.ts` (tested); this file only touches the process.
 *
 * The compile cache is turned on first and `main.ts` is imported after it, because the cache only
 * covers modules loaded once it is on (issue #35; see `compile-cache.ts`).
 *
 * @module
 */
import { enableCompileCache } from './compile-cache.ts'

enableCompileCache(import.meta.url)
const { main } = await import('./main.ts')

process.exitCode = await main(process.argv.slice(2))
