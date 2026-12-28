# perf/lazy-commands: built-in commands load their code when they run (framework#35, stacked on #88)

Worktree `packages/_work/fw-lazy-cmds`, cut from `origin/perf/command-boot-35` (PR #88, not merged yet). PR base is
`perf/command-boot-35`; retarget it to `main` once #88 merges. One patch changeset (`.changeset/lazy-commands-35.md`),
**not versioned**. #88's own notes are in its branch's NEXT.md and PR body.

## Done
- Built-in commands are stand-ins built from a generated manifest (`src/console/commands/manifest.ts`, written by
  `scripts/command-manifest.mjs`; it reads the commands as Linux and as Windows, make:model's help differs). Each
  stand-in imports its command from `sources.ts` on `run` (`lazy-command.ts`: one import per source, failed imports not
  cached, unknown source refused at start-up, stale manifest says how to regenerate).
- The app commands are ONE source (`app/index.ts`): one source per app module made the bundler cut the app's shared
  code into more chunks (`list` in an app 272 modules vs 251).
- `install:<name>` helpers moved from `packages.ts` to `install-commands.ts` (the runner imported packages.ts, so
  devkit + zod, on every command line). `env-check.ts` imports `devkit/env-editor.ts`, not the devkit barrel.
- Root-entry Zod schemas built on first use with `lazy()`: POST /query body (`http/resource-routes.ts`), the OpenAPI
  problem and `{id}` schemas (`openapi/document.ts`). zod itself is still imported by the HTTP layer.
- Tests: `command-help.golden.test.ts` (+ `__golden__/cli-help.*.snap`, recorded from the EAGER registry before the
  change: list, help, --help, --json help, usage errors, exit codes); `command-manifest.test.ts` (`--check`, metadata
  toStrictEqual, lazyCommands unit cases); `command-boot.test.ts` extended (--version/about/help/unknown outside a
  project and --version/about/`make:model --help` in an app load no command module, no devkit barrel, no zod);
  `scripts/smoke-dist.mjs` (built `list` outside an app loads no zod).

## Results (built CLI, skeleton-shaped app, interleaved before/after, lane b; the machine was heavily loaded)
Medians in ms, pass 1 / pass 2 (5 rounds each); modules before → after.
| command | before | after | modules |
|---|---|---|---|
| `--version` | 1,317 / 1,342 | 1,236 / 338 (min 312 / 227) | 157 → 21 |
| `about` | 790 / 1,575 | 230 / 2,502 (min 223 / 328) | 157 → 23 |
| `make:model --help` | 1,229 / 836 | 449 / 353 | 157 → 21 |
| `help` (in app) | 2,756 / 1,772 | 2,091 / 1,619 | 241 → 251 |
| `list` (in app) | 2,356 / 3,185 | 2,348 / 1,937 | 241 → 251 |
| `route:list` | 1,678 / 2,547 | 1,935 / 2,530 | 239 → 260 |
| `migrate:status` | 4,555 / 5,409 | 5,939 / 6,384 | 249 → 259 |
Pass 3 (app commands only, 9 rounds): route:list 2,596 → 2,680, migrate:status 7,481 → 4,572, list 1,935 → 2,172
(maxima up to 78 s: the numbers for app commands are noise-dominated). route:list's MINIMUM was higher after in all
three passes (1,309→1,576, 1,433→2,144, 1,725→1,994).

App commands load 10–21 more (smaller) framework chunks although ~510 KB less code: every `import()` split point makes
rolldown cut the app's shared modules into more chunks. Tried and dropped: one source per app module (worse, 272/274),
three sources (no change, 251), an eager registry for non-help command lines (worse, 276/286), a rolldown
`codeSplitting` group with entriesAware merging (the built CLI failed to start). Fixing it needs bundler chunk tuning.

## Left / next
- Decide whether the app-command module increase is acceptable or needs rolldown chunk tuning (separate PR).
- Skeleton `strut.js` (81 KB launcher, starts a second Node process per framework command): not measured here.
- zod off the app-command path needs the HTTP layer (create-http-app, resource-routes, openapi/*, model/schemas,
  validation/from-metadata) to load when the app first serves.

## How to verify
`node scripts/command-manifest.mjs --check`; `npx vitest run test/console test/support`; `npx tsdown && node
scripts/smoke-dist.mjs`; `node scripts/measure-boot.mjs --runs 5 --trace --compare <built checkout of #88>`.
