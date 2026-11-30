# v2/app-runtime: a generated app runs end to end (demo acceptance blockers)

Branch `v2/app-runtime`, cut from `v2/gaps` b0de9ca, with `v2/logging` f3e28b8 **merged** (not
rewritten) and `main` 79d5b78 (0.2.0-next.2) merged in (1d43576), so the changesets already released
sit in `.changeset/pre/`. Head **cd6f01e** (same as `origin/v2/app-runtime`). Evidence for the demo
items: `C:\personal_projects\strutvane-demo\ACCEPTANCE.md`.

## Status (2026-11-27)
- Every demo item below and the hardening items are done, each with tests, all committed at cd6f01e.
- This session changed **no source or test file**: only this NEXT.md (uncommitted, see "Not
  committed"). The gate is green 3x in a row at cd6f01e (3,796 passed each run; numbers below),
  *(agent-reported)* until the coordinator re-runs it.

## Not committed (on purpose)
- The office git identity was active on this machine on 2026-11-27, so the project lead asked for
  no commit, push or `gh` call. **This NEXT.md is the only uncommitted change.** Next session (after
  `node scripts/identity-check.mjs` prints OK in the hub): commit it with
  `git commit -s -m "docs(next): app-runtime gate 3x green, open questions"` and push.

## Done: demo blockers (each with tests that fail on 0.2.0-next.1)
- **FW-1 / FW-2** `dev` and `build` boot `bootstrap/app.ts` (no `strutvane.config.ts` needed); `dev`
  mounts the project's Vite on the app port. `test/runtime/app-runtime.test.ts`.
- **FW-3** `start` serves `dist/web` (static + SPA fallback, caching, page CSP) via
  `Application.serveUi()`; routes and hooks win; API paths stay problem+json. Same file, including
  the demo layout (`apiPrefix: '/api/v1'`, auth routes under `/api/v1/auth`, manifest, UI, one port).
- **FW-6** `GET /.well-known/strutvane.json` from the application (`src/http/app/manifest.ts`):
  resources = `ResourceController` routes under the API base; fields from `.strutvane/resources.json`;
  per-actor capabilities from the API's own policies; nothing for an actor who may do nothing.
  `test/app/manifest.test.ts` (also with `/api/v1`: `app.apiVersion` = `v1`, still at the origin).
- **FW-8** logs to `storage/logs`: merged `v2/logging` (its suites run as their own Vitest project,
  serially, after the framework project).
- **FW-9** maintenance 503 not reported as an error. `test/exceptions/handler.test.ts`.
- **FW-11** `doctor`, `models`, `permissions`, `registry:build` on an application.
  `test/commands/app-inspect.test.ts`.
- **FW-14** `node strut design:use <crisp|vivid>`. Same file.
- **DOCK-2** with no `publicUrl`, request URLs used the bind address, so `0.0.0.0` failed the
  trusted-host check. Request URLs now use loopback for a wildcard bind; the `Host` header is still
  checked against loopback, the `APP_URL` host and `trustedHosts`. The bind comes from `--host`,
  `config('app.host')` or `APP_HOST`. `test/runtime/app-runtime.test.ts` ("DOCK-2").

## Done: hardening (each reproduced red first, then green)
- **Hand-written SQL and tenancy** (18763ef): with tenancy on, `connection.run(sql…)` and `whereRaw`
  naming a tenant table need an active tenant (`tenant_required`; unscopable table:
  `tenant_scope_missing`). Deliberate tenant-free work: `runWithoutTenant(reason, fn)` (exported
  from `/database`, reported to `onUnsafeTenancy` as `kind: 'scope'`), entered by the migration lock,
  `runSeeders` without a tenant, the v2 schema commands and every command in `app.commands`.
  `Application.handle` leaves it, so HTTP requests never inherit it. Tests:
  `test/database/orm/tenancy.test.ts`, `test/database/orm/app-database.test.ts` (SQLite, PGlite,
  MySQL, MariaDB, PostgreSQL), `test/foundation/foundation.test.ts`.
- **CSRF on groupless routes** (f3035dc): `app.addRoutes()` without a group gets `csrf`;
  `.withoutMiddleware('csrf')` opts out and shows in `route:list --security`.
  `test/app/protections.test.ts`.
- **Storage** (e60f293, 4ec741d, d218ca1, feb5f83, cd6f01e): inline only for display-only types,
  stored types are one plain media type (`test/storage/served-type.test.ts`); no XSRF cookie on
  shared-cacheable responses; metadata and partial uploads in `<parent>/.strutvane-disks/<name>/`,
  old in-root folders moved out on first use, tolerant of another process moving them first
  (`test/storage/local-sidecar.test.ts`); default `local` root `storage/app/private`; nested or
  shared local roots refused at boot (`invalid_filesystems_config`); `storage:link` refuses a folder
  with private files, `--force` doesn't override (`test/runtime/app-services.test.ts`,
  `test/commands/storage-link.test.ts`).
- **Value-based log redaction** (26216a3): core's `serializeError` redacts error
  name/message/stack/code and the cause chain. `test/core/logger-value-redaction.test.ts`.
- Changesets: `.changeset/app-runtime.md`, `app-runtime-hardening.md` (minor), `v2-logging.md`.
  `changeset version` NOT run (release time only).

## Results (2026-11-27, Windows 11, Node 24.21.0, npm 11.19.0, Docker Desktop 29.8.2 Linux engine)
All at cd6f01e after a plain `npm ci`. *(agent-reported until the coordinator re-runs them)*
- `npm run ci` (biome → tsc → vitest + coverage → tsdown → dist smoke):
  - run 1: exit 0, **228 files, 3,796 passed, 18 skipped**, 643 s; coverage
    96.40 / 90.88 / 97.24 / 97.48 (statements / branches / functions / lines; floor 90/90/85/90).
  - run 2: exit 0, **228 files, 3,796 passed, 18 skipped**, 461 s; coverage
    96.40 / 90.89 / 97.24 / 97.48.
  - run 3: exit 0, **228 files, 3,796 passed, 18 skipped**, 766 s; coverage
    96.39 / 90.88 / 97.24 / 97.48.
  - **3 green runs in a row**, 0 failed, no unhandled errors; tsdown build and the dist smoke test
    ("the replay sandbox works from dist/") passed each time.
  - The real-engine suites ran (MySQL 8.4, MariaDB 11.4, PostgreSQL 18 in containers named
    `strutvane-fw-test-<engine>-<pid>-<id>`, removed by the global teardown after each run).
  - biome: 0 errors, 3 warnings (`useOptionalChain` suggestions in test code, unchanged).
- `check-code-rules.mjs` OK, `check-deps.mjs` OK.
- `npm pack`: 219 files, 2.0 MB; `check-package.mjs`: "Package contents OK: 219 file(s)".
- publint 0.3.25 `--strict` on the tarball: "All good!".
- attw 0.18.5 `--profile esm-only` on the tarball: exit 0 (every subpath 🟢 for node16-ESM and
  bundler; node10 / node16-CJS ignored by the profile).
- `npm audit --omit=dev --audit-level=high`: exit 0; 4 moderate (esbuild ≤0.24.2's dev server via
  drizzle-kit → @esbuild-kit), unchanged from `main`.

## Failures and how they were handled
- The 2026-11-25 run 1 had 8 failures, all test timeouts while the CPU sat at 100% (those files
  passed alone, 259/259). On 2026-11-27 run 1 shared the machine with another job's database run
  (two sets of `strutvane-fw-test-*` containers at once, CPU at 100%), and every test passed inside
  the existing 60 s test/hook timeouts. So no test was changed: no timeout raised, no assertion
  touched. If a timeout comes back under load, profile that file alone first
  (`npx vitest run <file> --reporter=verbose`) before giving it a longer, commented timeout.

## Open questions for the project lead
1. **API prefix.** The framework default stays **`/api`** (CONSISTENCY #33). The demo, the DX docs,
   auth's docs and the UI's default `apiUrl` use **`/api/v1`**. `/api/v1` works when configured
   (`withRouting({ apiPrefix: '/api/v1' })`; covered by the FW-3 demo-layout test and the manifest
   test). Decide: (a) keep `/api` as the framework default and have the skeleton set `/api/v1`
   (today's state), or (b) move the default to `/api/v1` (needs an ADR / CONSISTENCY change and a
   changeset). Either way the hub needs a record for "/api/v1 in generated apps".
2. **Paths beside a versioned API base.** With `apiPrefix: '/api/v1'`, the UI excludes only
   `/api/v1/**`, so a `GET /api/anything-else` (for example a UI still configured for `/api`) gets
   `index.html` with 200 instead of a 404 problem; non-GET requests are still 404 problems. This is
   what `test/runtime/dev-ui.test.ts` asserts today (`/api` and `/api/v10` are UI paths). Option:
   when the base ends in `/vN`, also exclude its parent (`/api`). Not changed here: it changes a
   tested contract.
3. **DOCK-1** (Docker on Windows: the ownership check refuses the bind-mounted project). Options:
   1. trust the root when `STRUTVANE_IN_CONTAINER=1` **and** the root is the compose `working_dir`
      (`/app`) **and** the process is not root;
   2. the installer writes `STRUT_UID=0`/`STRUT_GID=0` on Windows hosts (no framework change, but
      the check is off in those containers);
   3. the app on a named volume inside the container (also helps DOCK-3), the bind mount only for
      source sync. Most work, safest.
4. Carried over from `v2/logging` (still open): default output is now
   `storage/logs/strutvane-YYYY-MM-DD.log` instead of JSON on stdout; request logging (one line per
   request, RFC-0004 §1) not ported (framework `http.onResponse` hook or log-viewer?); `log:clear`
   is not marked `destructive`; a `custom` channel fails `config:cache` with `invalid_logging_config`.

## Notes for other repos (what they must change)
- **skeleton** (`packages/skeleton`, checked on `fix/tenant-role-scopes` d2ed748):
  - `template/config/filesystems.ts` still has `local: { root: 'storage/app' }` next to
    `public: { root: 'storage/app/public' }`. With this branch that **stops the boot** with
    `invalid_filesystems_config`. Change it to `root: 'storage/app/private'` and ship
    `template/storage/app/private/.gitignore` (`*` + `!.gitignore`). The sidecar folder
    `storage/app/.strutvane-disks/` is already ignored by `template/storage/app/.gitignore` (`*`).
  - Set `withRouting({ apiPrefix: '/api/v1' })` if the lead keeps option 1(a); `routes/web.ts`
    registers `/` (welcome), which wins over the UI's `/`: drop it with `--ui admin`. Optional
    `host: env.string('APP_HOST', '')` in `config/app.ts`.
- **installer** (`packages/create-strutvane`, checked on `fix/tenant-role-scopes` f261703): two
  commands it uses **exist nowhere** in the framework (grep of `src/` at cd6f01e):
  - `node strut db:prepare --json` is **run** for "your own server" databases
    (`src/steps/database.ts:188`), so that install path fails today;
  - `node strut docker:prod` is **printed** (`src/templates/project.ts:372`,
    `src/templates/workflow-files.ts:146,173`).
  Either the installer stops using them or the framework builds them (`db:prepare` belongs with
  #132 / the env-connections work: roles, TLS; `docker:prod` with ADR-0021).
- **auth / add-ons:** a package route added with `addRoutes()` and no group is now CSRF-checked;
  webhooks and token-only endpoints taking cross-site POSTs need `.withoutMiddleware('csrf')`. Raw
  SQL on tenant tables outside a tenant needs `runWithTenant` or `runWithoutTenant(reason)` (console
  commands already run in one). `install:redis`/`install:files` must come from those packages;
  auth to confirm `install:teams`, `token:create`, `user:password`.
- **ui:** filter operator `null` in resources.json is published as `isNull` + `isNotNull`; only
  call `/auth/tenants` with tenancy (UI-2); the manifest may list zero resources until FW-4/FW-5
  land: show the shell, not an error.
- **FW-13** (`migrate`'s v1 description) left alone: `migrate` belongs to `v2/data-crud`.

## URL contract (framework ↔ ui ↔ auth)
- Manifest: the origin's `/.well-known/strutvane.json`, whatever the API base. `app.apiVersion` is
  the base's version segment (`apiVersionOf`). Resource `path` is relative to the API base.

## Hub follow-ups (the hub owns these files)
- Integration map (docs/17): `runWithoutTenant` (a tenancy scope packages may enter for CLI work);
  from `v2/gaps`: tokens `CacheDriverRegistry`, `RateLimitStore`, `UsedSignatureStore`,
  `PolicyRegistry`, `app.addMessages()`; domain event `<model>.restored`, events delivered after
  commit; devkit `context.app`.
- CONSISTENCY entries: `storage/app/private`, the `/api/v1` demo prefix (open question 1).

## Carried-over follow-ups (not on this branch)
1. Before the generated CRUD API calls the ORM: an allow-list for request-driven `?include=`
   relation names, opt-in totals and an offset cap for `paginate()` (hub `docs/12` §3.2).
2. Commands a provider registers in `register()` are not in the CLI yet; `withCommands()` ones are.
3. Node 24 has no `--allow-net`: the replay sandbox closes the network in-process. Revisit when the
   minimum Node moves.
4. A richer session-driver contract for redis needs an RFC (auth consumes it).

## Next
1. Commit this NEXT.md (identity-check OK first), push.
2. Coordinator: re-run the gate 3x (`npm ci`, `npm run ci`, Docker on), then merge to `main` with
   the other demo branches (`v2/data-crud`, env-connections) in release order; `changeset version`
   at release time; the lead approves the npm release.
3. Lead: answer open questions 1–3; then the skeleton and installer changes above; re-run the demo
   acceptance (`strutvane-demo/acceptance`) and flip the `it.fails` tests that now pass.

## How to verify
```bash
npm ci
npm run ci        # 3x in a row; Docker on for the MySQL/MariaDB/PostgreSQL suites
node .github/scripts/check-code-rules.mjs && node .github/scripts/check-deps.mjs
npm pack --pack-destination ../pack && node .github/scripts/check-package.mjs
npm exec --yes --package=publint@0.3.25 -- publint run ../pack/strutvane-framework-0.2.0-next.2.tgz --strict
npm exec --yes --package=@arethetypeswrong/cli@0.18.5 -- attw ../pack/strutvane-framework-0.2.0-next.2.tgz --profile esm-only
npm audit --omit=dev --audit-level=high
# the branch's own suites:
npx vitest run test/database/orm/tenancy.test.ts test/database/orm/app-database.test.ts \
  test/app/protections.test.ts test/storage test/commands/storage-link.test.ts \
  test/runtime/app-runtime.test.ts test/runtime/app-services.test.ts test/core/logger-value-redaction.test.ts
```
