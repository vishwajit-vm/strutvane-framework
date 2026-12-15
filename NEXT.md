# fix/0.5.5-dx-errors: migration error DX, interrupted MySQL migrations, test hygiene, drizzle-kit audit (from `origin/main` 864767c, 0.5.4)

Worktree `packages/_work/fw-055`. One patch changeset (`.changeset/dx-errors-0-5-5.md`), released as 0.5.5.
Another agent may work on `fix/multi-project-dev` (dev/port/services code only); this branch doesn't touch those files.

## Done
1. **Unknown migration builder methods (D-19).** `src/schema/method-guard.ts`: `schema`, `t` and every column
   builder are a typed Proxy over the real object (known methods unchanged, chains stay guarded, `#private`
   fields work, `then`/`toJSON` probes stay `undefined`). Unknown calls throw `SchemaError` `unknown_method`
   with the call (`t.email('email')`), a translation table for Laravel/Knex names, did-you-mean
   (`closestMatch`), the column-type list and a docs link. `replayMigrations` attributes any thrown error to
   its migration and reads `file.ts:line:col` from the stack (`attributeToMigration`, `locationInStack`);
   plain JS errors become `migration_error`. The worker passes `location`; the sandbox keeps it only when it
   is `<named migration>:<n>:<n>`. `Model(table, options)` refuses unknown option keys
   (`invalid_model_options`). Docs: `docs/database.md` § Column types and modifiers. Type tests: unknown
   methods still fail to compile. A test checks the make:migration stubs and the docs samples.
2. **framework#53.** `src/migrations/statement-effect.ts` reads every MySQL/MariaDB statement shape the DDL
   compiler writes and probes `information_schema`. `runner.ts` `settleInterrupted`: on resume (up and
   rollback) the next statement is `applied` → recorded + skipped (event `already-applied`), `pending` → run,
   `unclear` → `migration_interrupted` with the check and the exact `UPDATE`, `unknown` shape → run as before
   (failure hints now include the `UPDATE` to record it by hand). Rollbacks now set `undo_progress = 0`
   before their first statement (a kill after statement 1 left no trace before: found by the new test).
   Tests `test/migrations/v2/interrupted.test.ts` on real MySQL 8.4 + MariaDB 11.4: simulated kill after every
   up and down statement, the unclear case, and a real SIGKILL of a child process.
3. **Test hygiene.** `test/helpers/temp-dir.ts` (tracked temp dirs removed after each file, pass or fail),
   leak fixes (orm-errors apps never shut down, wiring, app-services, schedule, project-fixture, …), static
   guard `test/helpers/temp-dir-hygiene.test.ts`; Docker test containers removed with `rm -f -v`, labelled
   `strutvane.test=1`, prefix from `STRUTVANE_TEST_CONTAINER_PREFIX`, `DOCKER_CLI_HINTS=false`.
4. **D-20.** drizzle-kit moved from `dependencies` to an optional peer (`>=0.31.11 <0.32`) + dev dependency.
   No stable drizzle-kit without `@esbuild-kit` exists (latest 0.31.11; 1.0.0-beta.24 drops it but is beta),
   and an `overrides` pin of esbuild 0.18 → 0.25 inside `@esbuild-kit/core-utils` would be untested against
   its loader. Only the v1 planner (and `createTestApp`) loads it, lazily, with a friendly error when missing.
   `npm audit --omit=dev` here: 0 vulnerabilities.
5. The framework never spawns `docker` itself (grep), so `DOCKER_CLI_HINTS` is only set in the test helpers.
   The "What's next: Gordon" hint comes from the app's own `docker compose` calls (skeleton/installer).

## How to verify
`STRUTVANE_TEST_CONTAINER_PREFIX=fw1215-t STRUTVANE_TEST_DOCKER=require npx vitest run test/migrations/v2/interrupted.test.ts test/schema/method-guard.test.ts test/database/orm/model-options.test.ts test/migrations/drizzle-kit-optional.test.ts`, then the full gate `npm run ci`.

## Next
- skeleton / create-strutvane: set `DOCKER_CLI_HINTS=false` where they run `docker compose`.
- Follow-up (from the hygiene sweep, not fixed): `src/storage/multipart.ts` `cleanup()` has no `maxRetries`, and
  a failing cleanup in `parseMultipart`'s error path replaces the original error (Windows EBUSY can leak the
  upload folder).
- When drizzle-kit 1.0 is stable, move the v1 planner to it (no `@esbuild-kit`).
