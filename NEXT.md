# perf/command-boot-35: faster `node strut` start in an app (framework#35, from `origin/main` 6db8bac)

Worktree `packages/_work/fw-boot-35`. One patch changeset (`.changeset/command-boot-35.md`), **not versioned**. PR to
`main`, not merged.

## Measured first (Windows laptop, Node 24.21, 2026-12-28, lane b; another suite ran in lane c)
- `scripts/measure-boot.mjs` (new): a skeleton-shaped app (SQLite, no add-ons) in a temp folder with the BUILT package
  installed (dist copied, node_modules linked), each command in a fresh process; `--compare <before checkout>` runs the
  two builds in turns; `--trace` counts modules per package.
- CPU profile of `list` before: Node's module loader 1,439 ms (42%), file `open` 823 ms (24%), GC 217 ms, `stat` 104 ms;
  the framework's and the app's own code about 150 ms. So module COUNT is the cost, as the issue's profile said.
- Module graph of `list` before: 377 modules: drizzle-orm 136, zod 95, framework dist chunks 78, hono 31. drizzle-orm came
  in through the root entry: `src/index.ts` re-exports `src/schema/compile.ts` (v1 schema compiler), which imported
  drizzle-orm at load; only v1 migration planning calls it.

## Done
- `src/support/lazy.ts`: `lazyImport()` (requires the package's ESM build via `import.meta.resolve`, same instance as
  `import`; `require` would load drizzle's CJS copy). `src/schema/compile.ts` loads drizzle-orm, pg-core, sqlite-core on
  the first compile.
- Tests: `test/support/lazy.test.ts` (lazyImport), `test/support/lazy-boot-deps.test.ts` (source scan now also
  drizzle-orm/-kit and the drivers, subpaths count), `test/console/command-boot.test.ts` (real processes from source in
  a skeleton-shaped app under a load hook: list, route:list, app command, --version, help load no drizzle, driver or
  generator-only package; fails on origin/main for the three app commands), `test/console/command-boot.perf.test.ts`
  (test:perf; min < 5 s, median < 10 s from source), `scripts/smoke-dist.mjs` (built root, /database, /schema entries).
- Docs: `docs/development.md` § "Command start-up time (issue #35)".
- Tried and dropped: Node's compile cache (`module.enableCompileCache()` in `bin.ts`, cache in `node_modules/.cache`,
  private-folder checks after a security review). Interleaved A/B: `list` 1,459 ms with it vs 1,403 ms without (no
  gain), `--version` 1,106 vs 892 ms (slower). Reverted in this branch; the history keeps it.

## Results (interleaved, 5 rounds each, two passes; medians, ms)
| command | before | after | modules before → after |
|---|---|---|---|
| `list` | 3,730 / 3,803 | 2,145 / 1,729 | 377 → 241 |
| `route:list` | 3,792 / 3,752 | 1,561 / 1,856 | 375 → 239 |
| `migrate:status` | 4,453 / 4,499 | 2,174 / 2,561 | 385 → 249 |
| `about` | 857 / 1,393 | 921 / 1,422 | 157 → 157 |
| `--version` | 847 / 1,981 | 837 / 2,814 | 157 → 157 (noise; nothing changed there) |

## Left for later (not in this branch)
- Remaining cost of an app command: file opens (444 ms) and module loader (390 ms) for 241 modules; zod (95 files) is
  used at module level across the root entry (model schemas, HTTP validation, OpenAPI).
- Commands that load no app (`--version`, `about`, `make:*` help) still load every built-in command's implementation
  (1.8 MB of framework chunks + zod) because `builtins.ts` imports them all; lazy command modules would fix that.
- The skeleton's `strut.js` starts a second Node process for every framework command (an in-process import would save
  one Node start).

## How to verify
`npx tsdown`, then `node scripts/measure-boot.mjs --runs 5 --trace --compare <checkout of origin/main, built>`;
`npx vitest run test/console/command-boot.test.ts test/support`; `npm run test:perf`.
