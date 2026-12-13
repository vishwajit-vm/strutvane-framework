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
