# feat/manifest-belongs-to-many: the manifest describes belongsToMany relations (H-02, RFC-0011 ACCEPTED 2026-12-12, decision #146)

## 2026-12-12 (account A, agent session): merged with main 0.4.2, aligned with the accepted RFC, gated
- **Merge:** `origin/main` (0.4.2, 28 commits) merged in (fcb9614, no rebase). Conflicts only in README.md (kept both: the RFC-0011 bullets and main's H-04 "Errors are problems" text) and NEXT.md.
- **Gap closed against the accepted RFC (§3a "both paths change together"):** H-04 is on main, so a duplicate under a composite unique index is now ONE `unique_combination` issue (path `[]`, `params.fields`). `ResourceController.assertLinkIsNew` now answers the same shape (`uniqueCombinationIssue`, keys in column order) with or without the index; the HTTP test checks both pivots (indexed `product_tag`, unindexed `category_product`) on every engine. Commit ad1f87e.
- **Changeset:** `.changeset/manifest-many-to-many.md` is now **minor** with user-facing wording (ships in 0.5.0 with RFC-0014 aggregates, per the coordinator). NOTE: RFC-0011's Compatibility section still says "a patch in the 0.4 line"; the hub RFC needs a one-line amendment, and the ui peer range decision (RFC: raise the floor to the first framework that sends `relations`) now means `>=0.5.0`, while ui keeps `^0.4.0` until that release.
- **Checked against the accepted RFC, no other gap found:** contract members and docs (§1); deny-by-default rules 1–5 and each capability's conditions (§2); the final prune pass after v1 `manifest.build` hooks and as the last v2 step (§2); duplicate check runs after policy + parent `update` checks, tenant-scoped (§3a, §4).
- **Gate** (`npm ci`, then `STRUTVANE_TEST_DOCKER=require npm.cmd run ci`, Docker Desktop up; logs `packages/_work/_test-logs/fw-h02-1212-gate{1..6}.log`) *(agent-run, coordinator to re-verify)*: runs **4, 5, 6 in a row green**, each 319 files, 6,145 passed / 30 skipped, coverage 96.37–96.38 / 90.97–90.99 / 97.22 / 97.49–97.5, build + dist smoke OK. Before them: runs 1 and 2 green (same numbers); run 3 failed once in the unrelated `test/commands/schedule-process.test.ts` ("two schedule:run processes on postgres": a child process exited 1 after 25 s while the machine was at 100% CPU with another agent's gate, then `database … is being accessed by other users` at cleanup). Re-run, not changed.
- **Still open (not this branch):** the v2 `Application` manifest runs no `manifest.build` hooks and the v2 `ResourceController` no `resource.beforeWrite` (pre-existing, worth its own issue); pivot index scoping (RFC "Deferred", 0.5 line).
- **Next:** coordinator re-runs the gate 3x; PR with `Closes #29`; CI on all OS; release with 0.5.0 (do NOT merge alone: RELEASE_ENABLED).

## 2026-12-07 (account A, agent session): done, draft PR open, waits for RFC-0011 acceptance (issue #29)
- **Contract (additive, `src/contracts/manifest.ts`):** `ResourceDescriptor.relations?: readonly ResourceRelationDescriptor[]`; `ResourceRelationDescriptor { name, kind: 'manyToMany', label, target, titleField, pivot }`; `PivotDescriptor { path, foreignKey, relatedKey, maxPerPage, capabilities }`; `PivotCapabilities { list, attach, detach }`. The WIP's `foreignKeyType`/`relatedKeyType` were removed (not in the RFC; a client uses the linked resource's `id` field type). `maxPerPage` was added after the architecture review (hub #22) and is in the revised RFC.
- **Builder (`src/http/app/manifest-relations.ts`, `manifest.ts`):** per actor, deny by default (allow-listed belongsToMany on a served pure pivot; target in this actor's manifest; two different visible id keys pointing at the two primary keys; at least one capability). `list` also needs `viewAny` on both parents and a visible pivot id; `detach` needs a visible pivot id. `pruneManifestRelations` runs last in the v2 manifest and after the v1 `manifest.build` hooks (`src/openapi/manifest.ts`): drops relations whose target is gone or kind is unknown; a hidden title field falls back to `id`. `maxListPageSize()` (`src/database/orm/resource.ts`) feeds `maxPerPage` from `Application#manifest`.
- **API change (`ResourceController.assertLinkIsNew`):** a duplicate link on a pure pivot (create, or update moving a link) answers 422 `validation_failed` with `unique` on each key, with or without a unique index (the index already answered that; the review assumed 409, see RFC §3a).
- **Facts found:** the v2 `Application` manifest runs no `manifest.build` hooks and `ResourceController` runs no `resource.beforeWrite` (only the v1 `createHttpApp` path does), so auth's field rules don't reach the v2 manifest at all (pre-existing; worth its own issue). The pivot-parent check in `assertPivotParentsUpdatable` uses each parent model's discovered policy (else admins-only), while the manifest uses each parent controller's resolved policy (explicit, discovered, fallback): they differ only for a controller with an explicit policy.
- **Tests:** `test/app/manifest-relations.test.ts` (unit: shape, policies, before(), guest, hidden target, no pivot capability, routes, eq filter, fillable, pure pivot, hidden/wrong/missing keys, id casts, primary-key targets, missing/mangled `relations`, maxPerPage, pivot without id, parents not listable, sides independent, self-referential same key, prune pass incl. v1 hooks); `test/database/orm/manifest-many-to-many.test.ts` (HTTP, SQLite/Postgres/MySQL/MariaDB: manifest per actor agrees with the API, list/attach/detach requests, duplicate links with and without the index); `test/contracts/types.test-d.ts` (exact members, readonly, kinds, required pivot/page size/capabilities); `relations-include.test.ts` unchanged and green (its indexed duplicate still 422).
- **Gate:** see the PR description (3 runs, logs `packages/_work/_test-logs/fw-h02-gate{1,2,3}.log`).
- **Changeset:** `.changeset/manifest-many-to-many.md` is **patch** (RFC-0011 Compatibility: 0.4.N so add-ons' `^0.4.0` peers accept it). The task brief asked for minor; flagged to the coordinator. `changeset version` not run.
- **Next:** RFC-0011 acceptance (hub PR #22, branch `rfc/manifest-belongs-to-many`); coordinator re-runs the gate 3x; PR CI on all OS; then the ui part (`feat/belongs-to-many` in ui, nothing committed yet) with its framework peer floor raised to the release carrying this; follow-ups: pivot index scoping (RFC Deferred), v2 manifest hooks.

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
