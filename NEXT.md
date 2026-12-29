# feat/rfc42-o1-query-timing: RFC-0042 O1, `QueryEvent.startedAt` and `connection`

Worktree `packages/_work/fw07-o1`, cut from `origin/main` c9af499 (0.5.9). Target **0.7.0**: one minor
changeset (`.changeset/rfc42-o1-query-timing.md`), not versioned. **Merge after framework 0.6.0 ships.**

## Done
- `src/database/db/connection.ts`: `QueryEvent.startedAt` (`performance.timeOrigin` + the monotonic start mark,
  never `ClockToken`) and `QueryEvent.connection`; `new Connection(driver, { name })`, `Connection.name`,
  `ConnectionOptions`, `UNNAMED_CONNECTION` (`'unnamed'`, deliberately not `default`); an empty or padded name is
  refused at construction.
- Names flow from configuration: `openDatabase` / `openDatabaseLazily` take `name`; `openAppConnection` passes its
  `name` (`default` from `bindDatabase`, the declared name from `DatabaseManager`); `migrate*` and `db:seed`
  (`schema-commands.ts`) pass `--database` or `default`; `security:check`'s server connection passes its name.
- Docs: `docs/database.md` "Query events (`onQuery`)". Changeset lists the break for hand-built `QueryEvent` fakes.
- Tests: `test/database/query-event.test.ts` (window check, fake `ClockToken` ignored, unnamed / given / refused
  names, `default` + two configured connections through `bindDatabase` and `DatabaseManager`, the three openers),
  `test/database/query-event.test-d.ts` (required fields; a literal without them fails to compile).

## Verified locally (Windows, SQLite in process)
- `tsc --noEmit` (root and `test/database/orm/tsconfig.json`): clean. biome on touched files: clean.
- query-event (runtime + types) and neighbours foundation/database, orm/named-connections, connection-safety,
  lazy-driver: 5 files, 516 passed.

## Next
1. GitHub CI on all OS is the full-suite evidence (decision #151).
2. Hub: docs/17 §3 (`DatabaseConnectionToken`, `Connection.onQuery`) gains "the payload carries `startedAt` and
   `connection`" (RFC-0042 §14), in the hub PR that records the 0.7.0 release.
3. observability and inspector adopt the fields after 0.7.0 is published.
