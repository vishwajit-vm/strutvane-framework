# perf/lazy-boot-deps: heavy dependencies off the CLI startup path (issue #35, framework part)

Worktree `packages/_work/fw-lazy`, on top of `origin/main` 9e64e68. One patch changeset
(`.changeset/lazy-boot-deps.md`); `changeset version` NOT run. Not pushed: the coordinator reviews
and pushes. The auth part of #35 is strutvane-auth#20.

## Why they were loaded (traced with a `module.registerHooks` resolve/load hook, `list` in a fresh 0.4.1 app)
Every command module is imported eagerly by `src/console/commands/builtins.ts` (`list` needs each
command's name and flags), and several of them import helpers that statically imported a heavy
package at module scope:
- `diff`, `magicast` (+ `@babel/parser`), `node-diff3`: `builtins → app/index → app/key-rotate →
  commands/env → src/devkit/index.ts → secret-files.ts / app-patcher.ts (+ config-patcher.ts) /
  merge/merge.ts`.
- `oxc-parser` (native binding): `builtins → design → packages → make/apply → registry/compiler →
  registry/analyze.ts`; also `console/project/package-migrations.ts`, `migrations/sandbox.ts`,
  `runtime/inverse-relations.ts`, `schema/generate/model-options.ts`.
- `@clack/prompts`: `builtins → doctor → framework/run.ts → framework/prompter.ts`.
- `busboy`: the CLI loads the framework's own contribution (`dist/commands.mjs`) to list its
  commands; `commands.mjs → create-http-app → route → storage/multipart.ts`.

## Done
- `src/support/lazy.ts` (new, a leaf: imports only `node:module`): `lazy(load)` memoizes a sync
  loader and forgets a failed load (next call retries); `lazyRequire<T>(specifier)` loads a
  package with `createRequire(import.meta.url)` on first call. Node >= 24 `require()`s ES modules
  synchronously and shares the instance with `import` (tested). Sync callers keep their sync
  signatures, so no public API changes.
- Lazy now: `oxc-parser` (5 files), `magicast` (2), `diff`, `node-diff3`, `busboy` (loaded before
  the temp folder and outside the parser's try, so a missing package is a 500, never a "malformed
  upload" 400), `@clack/prompts` (`await import()` on the first question in
  `createInteractivePrompter`; tests still inject their own API).
- Tests: `test/support/lazy.test.ts` (memoization, falsy values, retry after failure, ESM-only and
  CJS packages, missing package error not cached); `test/support/lazy-boot-deps.test.ts` (source
  scan: no static value import of the six packages anywhere in `src/`, plus scanner unit cases).
  `scripts/smoke-dist.mjs` (part of `npm run ci`) now runs the BUILT `strutvane list` under a
  module-load hook and fails if any of the six loads; verified it fails on the 0.4.1 dist
  ("loaded @clack/prompts, diff, magicast, node-diff3, oxc-parser") and passes on this build.

## Results (boot app = fresh 0.4.1 app, `node node_modules/@strutvane/framework/dist/console/bin.mjs list`, Windows, machine under load)
| | modules | median of 5 (ms) | runs (ms) |
|---|---|---|---|
| before (0.4.1 dist) | 753 | 1,858 | 1303, 1688, 1858, 1901, 1957 |
| after (this branch) | 705 | 1,765 | 1676, 1758, 1765, 1813, 2013 |
| after, second pair | 705 | 2,106 | 2037, 2102, 2106, 2122, 2525 |
| before, second pair | 753 | 2,255 | 2183, 2226, 2255, 2336, 2735 |

After: `diff`, `oxc-parser`, `magicast`, `@babel/parser`, `@clack/prompts`, `busboy`, `node-diff3`
= 0 modules each. Unchanged: drizzle-orm 136, zod 95, hono 31, `@hono/zod-openapi` +
`zod-to-openapi`. Timing is noisy (other agents were running); the module count is the
deterministic number. The boot app's original `dist` was restored after measuring.

## Gate
Run 1 (`STRUTVANE_TEST_DOCKER=require npm.cmd run ci`, real Postgres/MySQL/MariaDB via Docker,
quiet machine): exit 0. 317 files, 6,113 passed, 30 skipped; coverage 96.35 / 90.93 / 97.2 /
97.48; build ok; both dist smoke checks pass *(agent-reported)*. Only one run (usage budget);
after it, one comment line in `prompter.ts` was re-wrapped (biome check clean). The coordinator's
3x gate is still needed.

## Not done / next (need decisions)
- **Layering:** `src/devkit/*` now imports `../support/lazy.ts`. CLAUDE.md says devkit imports only
  `contracts` (and framework modules only `contracts` + `core`); `src/console` already imports
  `src/support/` today. `support/lazy.ts` is a pure leaf, but the coordinator should confirm
  `src/support/` as an allowed shared leaf layer, or move the helper into `contracts`/`core`.
- **Root entry (needs an RFC, out of scope here):** `@hono/zod-openapi` (+ `zod-to-openapi`, the
  ~305 ms item) is still loaded by `list` because the CLI boots the app
  (`main → foundation/load.ts → the app's bootstrap → @strutvane/framework` root `index.mjs →
  create-http-app`). The root entry re-exports the whole HTTP stack. I also tried loading
  `runtime/server.ts` lazily in `src/commands.ts`: no gain while the root entry pulls it in
  (713 modules, more chunks), so it was reverted; worth redoing together with the root-entry split.
- drizzle-orm (136) comes from `runtime/migrations.ts`/`migrations/files.ts`/`repository` in
  `commands.mjs` and the root entry; zod (95) from `devkit/index.ts` schemas. Both core, left as is.
- Possible larger win: let `builtins.ts` register command metadata and import each command's
  implementation on demand (a console-internal change, no public API).

## How to verify
1. `npx vitest run test/support` (31 tests).
2. `npx tsdown && node scripts/smoke-dist.mjs` (prints "list starts without …").
3. Module count: run `list` in a fresh app with a `module.registerHooks` load hook counting
   `node_modules/<pkg>` URLs, before and after copying this `dist/` into the app.
4. Gate: `STRUTVANE_TEST_DOCKER=require npm.cmd run ci`.
