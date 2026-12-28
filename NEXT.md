# feat/https-app-url-61: production refuses an APP_URL that is not https (framework#61)

Worktree `packages/_work/fw-https-61`, from `origin/main` e4231e8. Changeset
`.changeset/https-app-url-required.md` (`minor`, marked BREAKING, planned for 0.6; the lead decides the version).

## 0.6.0 (2026-12-28 evening)
The lead decided: framework **0.6.0** = this PR + #76 (RFC-0029 extension points); 0.5.9 ships first, then the
coordinator merges both. Merged `origin/main` f6b42e0 (#73 admin guard) into this branch, no conflicts. Changeset says
it is part of 0.6.0 (`minor`). New `docs/upgrading.md` "0.5 → 0.6" covers both PRs (apps and add-ons) and is linked from
the README documentation table.
- At version time (the version PR, not here): `changeset version` gives 0.6.0, and `strutvane.compat` in package.json
  must move from `^0.5.0` to `^0.6.0` in the same commit (`test/console/compat.test.ts` fails otherwise).
- Add-ons must widen both `peerDependencies["@strutvane/framework"]` and `strutvane.compat` (e.g. `^0.5.8 || ^0.6.0`),
  or the 0.6 CLI refuses them (`incompatible_package`).

## Done
- `src/security/boot-guards.ts`: `checkServeGuards` refuses by default (`BootError` `app_url_not_https`,
  `params.origin`); `APP_REQUIRE_HTTPS=false|0|no|off` is the only opt-out (one warning per start); unset/typo
  = on. `insecureAppUrl` takes `string | undefined` and returns `origin` (origin only, `not set`, `empty`,
  `not a URL`, `a <scheme> URL`). New `configuredAppUrl(config)`.
- `src/foundation/boot-error.ts`: optional `params` (`BootErrorOptions`, exported type); the CLI
  (`src/console/framework/errors.ts`) passes string params to the catalog; catalog entries
  `cli.error.app_url_not_https` / `cli.hint.app_url_not_https` (a test keeps them identical to the thrown text).
- `src/runtime/server.ts` logs the opt-out line at warn; doctor reads the URL the same way.
- Docs: `docs/security.md` § "Production requires an https `APP_URL`" (rules, proxy, opt-out, upgrade), `docs/http.md`.
- Tests: `test/runtime/production-https.test.ts`.

## Design decisions
- Production = `app.environment === 'production'` (the app's own resolution; unset APP_ENV is production).
- No exception for loopback / `*.localhost`; behind a TLS-terminating proxy APP_URL is still https.
- Only `start`/`dev` refuse; `security:check` and `doctor` keep failing even with the opt-out.

## Not done / next
- Skeleton and create-strutvane `.env.example`: document `APP_URL` must be https in production and the
  `APP_REQUIRE_HTTPS=false` opt-out (other repos; issue's last bullet).
- strutvane-docs upgrade guide entry for 0.6 (other repo).
- Review, CI, merge (the lead/coordinator). Do not run `changeset version` here.

## How to verify
`npx biome check . && npx tsc --noEmit && npx tsc --noEmit -p test/database/orm` then
`npx vitest run test/runtime/production-https.test.ts test/console test/foundation` (3x).

## Results (2026-12-28, Windows, lane b)
- `biome check .` clean; `tsc --noEmit` and `tsc --noEmit -p test/database/orm` clean.
- Targeted tests 3x in a row (production-https, serve-app, app-runtime, docs-agent-bugs, commands security/cli/
  app-inspect, console framework, foundation foundation/exports/extension-points, app boot-checks, exceptions
  handler, test/security): 24 files, 430 passed / 1 skipped each run. The full suite is GitHub CI's job.
