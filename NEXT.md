# v2/env-connections: every `.env` key, several databases, connection safety (CONSISTENCY #132)

Branch `v2/env-connections` (worktree `strutvane-work/fw-env`), head 46f7def plus **uncommitted
work** (2026-11-27: the office git identity was active, so the lead asked for no commits, pushes
or `gh` today). Based on the older `v2/gaps` b0de9ca, which is now in framework `main` (79d5b78,
0.2.0-next.2); **not rebased or merged** yet (that needs commits). Spec: hub
`spikes/CONSISTENCY-2026-11-15.md` #132, hub `docs/rfcs/0007-database-connections.md` (Draft),
ADR-0007 rule 4.

## Done

### Committed before today (28290f6, 0631fc9, 07723e0, WIP 46f7def)
- `config/database.ts` → `connections`: each extra connection reads `DB_<NAME>_*` (config wins
  over `.env`; `password`/`url` only from `.env`, `secret_in_config` otherwise;
  `DB_<NAME>_TEST_DATABASE` under `APP_ENV=testing`).
- `DatabaseManager` / `DatabaseManagerToken`: lazy, checked on first use (never at boot), one
  connection per name, closed on shutdown, not cached when configuration fails.
- ORM: `db.connection(name?)`, `connectionNamed`, `runWithConnections`, `useConnection(c, name)`,
  `forgetConnection`; model option `connection`; `Model.on(name)`.
- CLI: `--database=<name>` on migrate, migrate:status, rollback, reset, refresh, fresh, db:seed.
- Tests on SQLite, PGlite, MySQL 8.4, MariaDB 11.4, PostgreSQL 18; README; changeset
  `named-database-connections.md` (minor).

### Uncommitted (2026-11-27), finishing the WIP "connection settings"
1. **Empty keys never break boot; first use names the key.** The default connection now fails its
   first use with `invalid_database_config` (a `BootError` whose hint lists every key), like the
   extra ones (`database_not_configured`, `unknown_connection`, `invalid_connection_name`,
   `secret_in_config`). Settings are read with the app's `APP_ENV` (passed explicitly; the CLI uses
   `--env`/`APP_ENV`).
2. **TLS per connection** (`src/database/config.ts`): a server on this machine (`localhost`,
   `127.x`, `::1`, a socket, a URL without a host) may use any mode, so local Docker
   `DB_SSLMODE=disable` keeps working. In production (`APP_ENV=production` or unset) a server on
   another machine defaults to `verify-full`; `disable`/`prefer` are refused unless
   `DB_UNSAFE_NO_TLS=true` (`DB_<NAME>_UNSAFE_NO_TLS`). Outside production the mode is used as
   configured, except `prefer` to another machine, which means `require` (Node drivers can't fall
   back, so `prefer` would otherwise silently be plaintext; local hosts and Docker `disable` are
   unaffected). URL `sslmode`/`ssl-mode`/`ssl` become the mode and are removed from the URL; other
   `ssl*` URL parameters are refused (`DB_SSL_CA` is the one way). Whether a URL's server is on
   this machine is decided from every endpoint the driver would use: the host part and any
   `host`/`hostaddr`/`socketPath` query parameter (so `postgres://u@localhost/app?host=remote`
   counts as remote). Opt-out flags accept only `true`/`1`/`false`/`0`/empty.
3. **Owner credentials for migrations**: `DB_MIGRATION_URL`, or `DB_MIGRATION_USERNAME` +
   `DB_MIGRATION_PASSWORD` (`DB_<NAME>_MIGRATION_*`), used by `migrate`, `migrate:status`,
   `migrate:rollback/reset/refresh/fresh` and `db:seed` (`migrationSettings()`;
   `src/runtime/schema-commands.ts` → `commandDatabase`). The migration URL gets the TLS rules
   for its own host and may not carry TLS parameters; a password without a user is refused.
4. **PostgreSQL runtime role** (`src/database/runtime-role.ts` reads the catalog;
   `src/foundation/database-safety.ts` decides): when a connection opens (lazy driver
   `afterOpen`, before its first statement) a role that is a superuser, has the role attribute
   that exempts it from row-level security, is a member of a role with either (it can `SET ROLE`
   to it), or owns (or is a member of the owner of) a tenant table with the app's tenant column
   is refused in production with `privileged_database_role` (hint names the connection's own
   keys), unless `DB_UNSAFE_PRIVILEGED_ROLE=true`; elsewhere one warning per open in the app log.
   A refused engine is closed and the next statement opens and checks again (lazy-driver fix).
   Applies to the default and every named connection.
5. **`tenancyAudit(db, { column })`** (`src/migrations/rls.ts`): the tenant column is a parameter
   (`team_id` works; default `tenant_id`), ownership counts role membership (`MEMBER`), and
   `auditConnection(connection)` adapts an ORM connection.
6. **`node strut security:check`** adds, per connection: `database:<name>` (bad settings fail;
   an unconfigured extra connection is skipped), `database-tls:<name>` (mode and host; plaintext
   to another machine fails in production unless accepted, warns otherwise; `require` warns),
   `database-migration-tls:<name>` (the same for the owner URL, when set), `database-role:<name>` and `tenancy:<name>` (PostgreSQL; connects once; unreachable = warning).
   `--offline` skips the server checks. **`doctor` is unchanged on purpose:** it is the static
   project check in `src/console` (layering: console may use only contracts/core/devkit, and its
   own header assigns database checks to framework commands); `security:check` is that command.
7. Connection names whose keys would overlap are refused: `migration`, `test`, and
   `<name>_migration` / `<name>_test` next to a declared `<name>`.
8. Exports: `migrationSettings`, `tlsReport`, `isLoopbackHost`, `inspectRuntimeRole`,
   `runtimeRoleReasons` + types (`/database`); `auditConnection`, `AuditDatabase`,
   `TenancyAuditOptions` (root). README ("Connection safety, per connection"; tenancyAudit line),
   changeset `.changeset/database-connection-safety.md` (minor).

### Tests added
- `test/database/connection-safety.test.ts` (no server): TLS matrix host (9 kinds) × APP_ENV (5)
  × DB_SSLMODE (6) = 390 cases (incl. `host`/`hostaddr` URL parameters and host lists), URL TLS parameters, opt-out flags, owner credentials, the default
  connection's error, overlapping names, `inspectRuntimeRole`, `runtimeRoleGuard` (production
  refuses superuser/owner/member of a privileged role, warns locally, accepted with the flag, catalog error destroys the
  session, lazy driver closes a refused engine and re-checks), `databaseFindings` on fakes.
- `test/database/orm/app-safety.test.ts` (real PostgreSQL 18, roles and databases created per run
  and dropped): migrate with `DB_MIGRATION_URL` and `DB_REPORTS_MIGRATION_URL` → tables owned by
  the owner role, runtime role owns nothing; production runs as the runtime role on both
  connections; superuser / RLS-exempt role / owner / member of the RLS-exempt role each refused
  in production, warned locally, accepted with the flag; the extra connection's error names `DB_REPORTS_*`; `tenancyAudit` with `team_id`
  (runtime role clean, owner flagged, `NO FORCE` flagged); `security:check` findings per
  connection; `DB_SSLMODE=disable` to 127.0.0.1 in production.

## Results (2026-11-27, Windows 11, Node 24.21.0, npm 11.19.0, Docker Desktop; agent-reported)
- `npm ci`, then `STRUTVANE_TEST_DOCKER=require npm run ci` **3x in a row on the final code, all
  exit 0** (real MySQL 8.4, MariaDB 11.4, PostgreSQL 18 in uniquely named containers, removed
  after): each 198 test files, **3,713 passed / 17 skipped**, no unhandled rejections; coverage
  (stmts/branches/funcs/lines) run 1 96.37/90.76/97.15/97.36, run 2 96.38/90.77/97.15/97.36,
  run 3 96.37/90.75/97.15/97.36 (all above the 90/90/85/90 thresholds). Biome: 3 warnings, all in untouched
  files (unchanged from before).
- An earlier full run on the first version of this diff was also green (3,589 passed); the
  review fixes came after it, so it is not counted.
- `check-code-rules`, `check-deps`: pass. `npm pack` → 191 files, `check-package`: OK.
  publint 0.3.25 `--strict`: all good. attw 0.18.5 `--profile esm-only`: all green.
  `npm audit --omit=dev --audit-level=high`: exit 0 (4 moderate, unchanged from `main`).
- Failures along the way (all fixed, none weakened): a superuser listed every table as "owned"
  (pg counts a superuser as a member of every role; now only the attributes are named); the gate
  was stopped once mid-run to apply the review fixes (its orphaned vitest workers and that run's
  containers were removed).

## Review (strutvane-ecosystem-guardian, read-only, on the first version of this diff)
Fixed: a URL `host` parameter counted as local (now every endpoint decides); `prefer` outside
production to another machine was plaintext (now `require`); membership in a privileged role was
not reported (now `can SET ROLE to …`); the owner URL's TLS was not in `security:check` (now
`database-migration-tls:<name>`); TSDoc gaps; a certificate-parameter message named a key that
does not exist. Layering, error model, `console.*`/`any`/non-null, secrets, cleanup: no findings.
Not changed (noted): after a refusal in production every statement opens a new pool and reads
the catalog again (no backoff); a refusal is a configuration error, so this was left simple.

## Half-done / not done
- Nothing half-done in the code. Not committed (see top).
- Not rebased onto framework `main` 79d5b78 (expected conflicts: README, NEXT.md, maybe
  `src/foundation/application.ts`).

## Next
1. When the personal identity is back (`node scripts/identity-check.mjs` OK): commit by path on
   `v2/env-connections` (suggested: `feat(database): connection safety per connection (TLS,
   runtime role, owner for migrations)`), signed off; rebase or merge onto `main`; re-run the
   gate 3x; push; review with the security-reviewer agent.
2. Hub: RFC-0007 to Accepted with these keys; integration map §3 row for `DatabaseManagerToken`;
   docs/12 note that the runtime role is checked at connect time.
3. Skeleton (not this repo): `.env.example` and `config/database.ts` must list the keys below.
4. Installer (`src/templates/env.ts`, not this repo): the same keys; generated secrets only in
   `.env`. Docker mode keeps `DB_SSLMODE=disable` (works: local/testing are not production). The
   opt-in production Dockerfile/compose with host `db` needs TLS, or `DB_UNSAFE_NO_TLS=true`
   written explicitly with a comment. For PostgreSQL in Docker, consider an init script creating
   an owner role and a runtime role so local runs show no role warning.
5. Later (not in #132): per-connection migration folders (`--path`), read replicas.

### Keys the skeleton `.env.example` and installer `env.ts` must list
Secrets empty in `.env.example`: `*_PASSWORD`, `*_URL`, `*_MIGRATION_URL`, `*_MIGRATION_PASSWORD`.
- Default: `DB_CONNECTION`, `DB_URL`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_TEST_DATABASE`,
  `DB_USERNAME`, `DB_PASSWORD`, `DB_SOCKET`, `DB_SSLMODE`, `DB_SSL_CA`, `DB_MIGRATION_URL`,
  `DB_MIGRATION_USERNAME`, `DB_MIGRATION_PASSWORD`, `DB_MIGRATION_LOCK_TIMEOUT`,
  `DB_MIGRATION_REPLAY_TIMEOUT`, `DB_UNSAFE_NO_TLS`, `DB_UNSAFE_PRIVILEGED_ROLE`.
- Each extra connection (`MYSQL`, `PGSQL`, `SQLITE`, or the app's own name): `DB_<NAME>_DRIVER`,
  `_URL`, `_HOST`, `_PORT`, `_DATABASE`, `_TEST_DATABASE`, `_USERNAME`, `_PASSWORD`, `_SOCKET`,
  `_SSLMODE`, `_SSL_CA`, `_MIGRATION_URL`, `_MIGRATION_USERNAME`, `_MIGRATION_PASSWORD`,
  `_UNSAFE_NO_TLS`, `_UNSAFE_PRIVILEGED_ROLE`.
- Comments to carry: the `UNSAFE` keys are explicit production opt-outs (leave empty); the
  `MIGRATION_*` keys are the owner role used only by migrate/seed; the runtime role needs
  `ALTER DEFAULT PRIVILEGES FOR ROLE <owner> IN SCHEMA public GRANT SELECT, INSERT, UPDATE,
  DELETE ON TABLES TO <app>` (and `USAGE, SELECT ON SEQUENCES`).

## How to verify
```bash
cd strutvane-work/fw-env
npm ci
STRUTVANE_TEST_DOCKER=require npx vitest run test/database/connection-safety.test.ts \
  test/database/orm/app-safety.test.ts test/database/orm/app-connections.test.ts \
  test/database/orm/named-connections.test.ts test/data/rls.test.ts test/commands/security.test.ts
STRUTVANE_TEST_DOCKER=require npm run ci     # 3x in a row
node .github/scripts/check-code-rules.mjs && node .github/scripts/check-deps.mjs
npm pack --pack-destination ../pack && node .github/scripts/check-package.mjs
npm exec --yes --package=publint@0.3.25 -- publint run ../pack/*.tgz --strict
npm exec --yes --package=@arethetypeswrong/cli@0.18.5 -- attw ../pack/*.tgz --profile esm-only
npm audit --omit=dev --audit-level=high
```
Real-server suites start uniquely named containers and remove them after.
