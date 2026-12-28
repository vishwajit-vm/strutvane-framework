# Developing the framework

> Part of the [`@strutvane/framework` reference](../README.md#documentation). How to contribute is in [CONTRIBUTING.md](../CONTRIBUTING.md).

```bash
npm install
npm run ci   # lint → typecheck → tests (incl. type tests) + coverage → build
```

| Script | What it does |
|---|---|
| `lint` / `format` | Biome check / auto-fix |
| `typecheck` | `tsc --noEmit` with the strictest settings |
| `test` / `test:coverage` | Vitest on real engines (PGlite + libSQL): migrations, RLS, SQL ↔ memory property tests (fast-check), end-to-end HTTP, OpenAPI validation, upload attacks, type-level tests. Coverage thresholds: 90/90/85/90. |
| `test:perf` | Performance budgets (`*.perf.test.ts`, today the CLI registry), kept out of the gate |
| `test:soak` | Soak and spike (`test/soak/*.soak.ts`), kept out of the gate: a real server under mixed CRUD, auth-protected, error and aborted requests for `SOAK_MINUTES` (default 10), then `SOAK_SPIKE` (default 2,000) concurrent requests. Fails on a crash, an unexpected status, a 5xx in the spike, or steady heap, handle or database-connection growth. SQLite by default; `SOAK_DB=postgres://…` uses a throw-away Postgres database (its tables are dropped). `node test/soak/soak-driver.ts --minutes 10 --out soak.json` runs it without Vitest and prints every sample. With `SOAK_PG_CONTAINER=<a throw-away container>` as well, the Postgres chaos run stops, freezes (`docker pause`) and kills connections of that container mid-request, mid-transaction and mid-migration, and exhausts the pool: every request must get a bounded problem+json answer and the app must recover. |
| `test:tripwire` | The whole suite again under process tripwires (`--unhandled-rejections=strict`, `test/helpers/tripwires.ts`): a test file fails if anything raised an uncaught exception or an unhandled rejection, or if it left sockets, servers, timers or child processes running. Kept out of the gate because it runs every test a second time. |
| `build` | tsdown → one entry per subpath (`dist/index.mjs`, `dist/core/index.mjs`, `dist/console/bin.mjs`, …) + `.d.mts` |

This repo uses npm (>= 11.19). `.npmrc` turns on `strict-allow-scripts`, so only the install scripts approved in `package.json` `allowScripts` run (`npm approve-scripts <pkg>` after reviewing one), and third-party versions must be a day old (`min-release-age`).

Shared configs (`tsconfig.base.json`, `biome.base.json`, `vitest.shared.ts`, CI workflows) are synced from [strutvane-tooling](https://github.com/vishwajit-vm/strutvane-tooling). Don't edit them here.

## Command start-up time (issue #35)

Every `node strut <command>` is a fresh Node process that loads the CLI and, for most commands, the app's `bootstrap/app.ts` with the whole framework behind it. Four things keep that start short; each has a test, so a change that undoes one fails the gate:

- **Heavy packages load on first use.** A package only some commands need is never imported for its values at module load: synchronous code uses `lazyRequire()` from `src/support/lazy.ts`, or `lazyImport()` for a package that also has a CommonJS build and that other code loads with `import` (drizzle-orm: `lazyImport` gives the same module instance as `import`, `require` would load a second copy). Async code uses `await import()`. The packages: drizzle-orm and drizzle-kit (v1 migration planning only), the database drivers (`pg`, `mysql2`, `@libsql/client`, `@electric-sql/pglite`, once a connection opens), `oxc-parser`, `magicast`, `@clack/prompts`, `diff`, `node-diff3`, `busboy`. Kept so by `test/support/lazy-boot-deps.test.ts` (a source scan), `test/console/command-boot.test.ts` (real processes in a skeleton-shaped app, under a module-load hook) and `scripts/smoke-dist.mjs` (the built CLI and the built root, `/database` and `/schema` entries).
- **Built-in commands load their code when they run.** The registry is built from a generated manifest (`src/console/commands/manifest.ts`: each command's name, description, details, aliases, arguments, flags and examples), so `--version`, `about`, `help`, `list` outside an app and any `<command> --help` load no command's code, no devkit and no zod (about 80 modules instead of about 430 from source). A command's stand-in imports the real command from `src/console/commands/sources.ts` when it runs, and hands it the same context; help, parsing, error codes and exit codes come from the same declarations as before (golden files in `test/console/__golden__/cli-help.*.snap`). **After adding a built-in command or changing one's name, help text, arguments or flags, run `node scripts/command-manifest.mjs`**: `test/console/command-manifest.test.ts` runs it with `--check` and fails while the manifest is out of date. The script reads the commands twice, as Linux and as Windows, because some help text differs on Windows (`make:model`'s field syntax). Kept so by `test/console/command-boot.test.ts` (no command module, devkit barrel or zod for those commands) and `scripts/smoke-dist.mjs` (the built `list` outside an app loads no zod).
- **No schema is built at module load on the root entry.** The Zod schemas the root entry's modules need (the `POST /query` body, the OpenAPI problem and `{id}` schemas) are built on first use with `lazy()` from `src/support/lazy.ts`. zod itself is still imported by the HTTP layer (`create-http-app.ts`, `resource-routes.ts`, `openapi/*`, `model/schemas.ts`, `validation/from-metadata.ts`), so app commands still load it; taking it off their path needs the HTTP layer to load when the app first serves, a larger change.
- **A time budget.** `test/console/command-boot.perf.test.ts` (`npm run test:perf`, out of the gate) holds `list` and `route:list` in that app to a generous budget.

To measure, build and run the measurement script alone on a quiet machine (other processes move the numbers more than most changes do):

```bash
npx tsdown
node scripts/measure-boot.mjs --runs 5 --trace          # median/min/max per command, modules per package
node scripts/measure-boot.mjs --package ../other-checkout   # the same app against another build (before/after)
```

It writes a small app shaped like the one `npm create strutvane` makes (SQLite, no add-ons) in a temporary folder, installs the built package into it, and runs the built CLI in a fresh process per run.

Where the time goes (CPU profile of `list` in that app, Windows, 2026-12-28): opening files and Node's module loader are most of it, not the framework's own code, so the number of modules a command loads matters more than their size. That is why drizzle-orm (136 files) moved off the path, and why Node's compile cache (`module.enableCompileCache()`) was tried and not adopted: it saved nothing measurable for `list` and made small commands slower (probably because every module then also reads a cache file).
