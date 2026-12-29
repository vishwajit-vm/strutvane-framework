# feat/rfc42-e2-orm-clock: RFC-0042 E2, ORM timestamps from `ClockToken`

Worktree `packages/_work/fw07-e2`, cut from `origin/main` c9af499 (0.5.9). Target **0.7.0**: one minor
changeset (`.changeset/rfc42-e2-orm-clock.md`), not versioned. **Merge after framework 0.6.0 ships.**
W1 (`feat/rfc42-w1-safe-writes`) is stacked on this branch (its `update()` sets `updated_at` with `ormNow()`).

## Done
- `src/database/orm/config.ts`: `OrmConfig.clock` (core `Clock`, default `systemClock`), validated in
  `configureOrm`; internal `ormNow()` refuses a non-finite clock value (`RangeError`) before a row is written.
- `src/database/orm/model.ts`: create (`created_at`/`updated_at`), save (`updated_at`), soft delete (`deleted_at`)
  use `ormNow()`; restore clears it as before. `timeout()` deadlines and UUIDv7 keys stay on the system clock.
- `src/foundation/application.ts`: kernel boot calls `configureOrm({ clock })` with the bound `ClockToken` (after
  every `register()`); the kernel's shutdown puts `systemClock` back unless a later app set its own.
- Docs: `docs/orm.md` "Timestamps and the app clock". Changeset: behaviour change for tests only.
- Tests: `test/database/orm/clock.test.ts` (every engine: create/save/delete/restore with a test clock, default =
  system clock; invalid clocks refused), `test/foundation/orm-clock.test.ts` (boot sets it, a provider rebinding
  `ClockToken` in `register()` wins, system clock by default, shutdown restores, two apps), `test/database/orm-clock.test-d.ts`.

## Verified locally (Windows; Docker auto: MySQL, MariaDB, PostgreSQL containers + PGlite + SQLite)
- `tsc --noEmit` (root and `test/database/orm/tsconfig.json`): clean. biome: clean.
- clock.test.ts 12 passed (5 engines); orm-clock.test.ts 5 passed.
- See the PR for the neighbour run (units, notifications, queue/database, model, events, transactions, foundation).

## Next
1. GitHub CI on all OS is the full-suite evidence (decision #151).
2. webhooks and workflows can drop their own time columns after 0.7.0 is published.
