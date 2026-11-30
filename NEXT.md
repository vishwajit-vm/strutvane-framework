# v2/scheduler: the 0.3 task scheduler (Laravel's task scheduling, TypeScript-native)

Branch `v2/scheduler` (local only, from `main` 79d5b78 = 0.2.0-next.2). Nothing is committed: the
project lead asked for uncommitted files only (the office git identity was active). The previous
`NEXT.md` (v2/gaps) is in `main`'s history.

Sources: hub `docs/18-v2-blueprint.md` §2.2 (`schedule:list` / `schedule:run` / `schedule:work`) and
phase 2 (0.3), hub `docs/rfcs/0006-queues-and-background-work.md` §5 (lock store) and §14 (scheduler
sketch), ADR-0022 (logging lives in the framework).

## Scheduler design

### 1. Where tasks are declared

Laravel 11 declares tasks in `routes/console.php`. Strutvane apps import their route files in
`bootstrap/app.ts` (no file is loaded behind the developer's back), so the schedule follows the
same rule:

```ts
// routes/console.ts
import { defineSchedule } from '@strutvane/framework/schedule'
import { PruneTokens } from '../app/jobs/prune-tokens.ts'

export default defineSchedule((schedule) => {
  schedule.command('queue:prune-batches', ['--hours=48']).daily().onOneServer()
  schedule.command('reports:send').weekdays().at('08:00').timezone('Asia/Kolkata').withoutOverlapping()
  schedule.call('cleanup-temp', async ({ signal, log }) => { … }).everyFifteenMinutes()
  schedule.job(PruneTokens.with({})).hourly()          // queued, once queues land (see §2)
  schedule.exec('pg_dump', ['--file', 'backup.sql']).dailyAt('02:00').timeout(600)
})

// bootstrap/app.ts
Application.configure({ basePath }).withConfig(config).withSchedule(schedule).create()
```

Packages add tasks from a provider: `app.addSchedule((schedule) => …)` in `register()` or `boot()`.
The definitions run once, when a `schedule:*` command builds the schedule after boot (so they may
read config). `schedule:*` warns when `routes/console.ts` exists but the app registered no schedule
(the file was never imported).

### 2. Task kinds

| Kind | Runs | Identity (lock key) |
|---|---|---|
| `command(name, args?)` | `node <cli> name ...args` as a **child process** (Laravel runs `php artisan`), cwd = app root, no shell, args as an array | kind + name + args |
| `exec(file, args?)` | any executable as a child process, no shell | kind + file + args |
| `call(name, fn)` | `fn({ app, signal, log })` **in-process**, inside `app.run()` so facades work | kind + name (a name is required: closures have no stable identity) |
| `job(call)` | `call.dispatch()` in-process: any object with `dispatch(): Promise<unknown>` and an optional `job.name` (the queue branch's `JobCall` fits structurally, so the scheduler never imports queue code) | kind + job name |

App commands are never run in-process: `node strut` commands load and **shut down** the app they
run in, and the scheduler's app is the same cached module, so in-process commands would stop the
scheduler. A child process also isolates crashes and memory, like Laravel.

The lock key is `schedule:` + SHA-256(kind, target, cron, timezone) (Laravel hashes expression +
command), or `schedule:` + `.name(id)` when given. Two tasks with the same identity are refused at
build time (`schedule_duplicate_task`): they would share one lock.

### 3. Frequencies (the cron expression)

`cron('m h dom mon dow')`, plus Laravel's helpers: `everyMinute`, `everyTwoMinutes` …
`everyThirtyMinutes`, `hourly`, `hourlyAt(m)`, `everyOddHour`, `everyTwoHours` … `everySixHours`,
`daily`, `dailyAt('13:00')`, `at('13:00')`, `twiceDaily(1, 13)`, `twiceDailyAt(1, 13, 15)`, `weekly`,
`weeklyOn(1, '8:00')`, `monthly`, `monthlyOn(4, '15:00')`, `twiceMonthly(1, 16, '13:00')`,
`lastDayOfMonth('15:00')`, `quarterly`, `quarterlyOn(4, '14:00')`, `yearly`, `yearlyOn(6, 1, '17:00')`,
`weekdays`, `weekends`, `mondays` … `sundays`, `days([0, 3])`, `between('7:00', '22:00')`,
`unlessBetween('23:00', '4:00')`. Sub-minute frequencies (`everySecond`) are not offered: the
scheduler's resolution is one minute (documented).

Parser (`src/schedule/cron.ts`): five fields; `*`, `n`, `a-b`, `*/s`, `a-b/s`, `a/s`, lists; month
names `JAN`–`DEC` and day names `SUN`–`SAT` (case-insensitive); day-of-week `7` = Sunday; aliases
`@yearly @annually @monthly @weekly @daily @midnight @hourly`. Refused with `invalid_cron` and a hint:
out-of-range values, reversed ranges, step 0, empty items, six-field (seconds) and Quartz syntax
(`?`, `L`, `W`, `#`), `@reboot`. Vixie semantics: when **both** day-of-month and day-of-week are
restricted (neither starts with `*`) a day matches if **either** matches; otherwise both must.

### 4. Time zones and DST (the due-check)

Each task has a time zone: `.timezone(tz)`, else config `app.schedule_timezone`, else `app.timezone`,
else UTC. Invalid zones are refused (`invalid_timezone`). Wall-clock fields come from
`Intl.DateTimeFormat` (no dependency). `schedule:run` takes the minute it started in (the app clock,
floored), and a task is due at that instant `t` when:

1. its wall time `W(t)` matches the cron, **except** a fixed-hour task (hour field restricted) whose
   wall time already happened earlier that night: on a fall-back night 01:30 occurs twice and such a
   task runs only on the first one;
2. **or** the clocks just jumped forward (spring-forward gap before `t`) and a fixed-hour task's time
   fell into the skipped wall-clock minutes: it runs once, at the first minute after the gap
   (cronie's rule), instead of silently skipping a day.

Wildcard-hour tasks (`hourly`, `everyFiveMinutes`) follow real time: they run in both copies of a
repeated hour and are not caught up after a gap (that would double-run them). `nextRun(after)` uses
the same rules (computed per wall-clock day, not by scanning minutes), and a property test checks it
against a brute-force minute scan across DST transitions in several zones.

### 5. Options and locks

| Option | Behaviour |
|---|---|
| `.withoutOverlapping(minutes = 1440)` | lock `key` held while the task runs (released after; expires after `minutes`, so a crashed run never blocks forever) |
| `.onOneServer()` | lock `key@<due minute>` taken before running and **never released** (expires after 1 h): another server's `schedule:run` for the same minute skips it, even after the first finished |
| `.when(fn)` / `.skip(fn)` | sync or async conditions, checked after the due-check, before locks |
| `.environments('production', …)` | runs only when `app.env` is one of them |
| `.evenInMaintenanceMode()` | by default tasks don't run while the app is down (`node strut down`), like Laravel |
| `.runInBackground()` | starts the task and moves to the next one (default: one after another, in declaration order). `schedule:run` still waits for background tasks before it exits, so locks are released and hooks run |
| `.timeout(seconds)` | the child process **and everything it started** get SIGTERM, then SIGKILL after a grace period (POSIX: the child leads its own process group; Windows: `taskkill /T /F`, no shell); closures and jobs get their `signal` aborted and the run counts as failed (`schedule_task_timeout`). A closure that ignores the signal keeps its overlap lock until it settles; when the process is about to exit (`drain({ abandon: true })` in `schedule:run`/`test`/`work`) the lock is released with a warning, because the work dies with the process |
| `.before/.after/.onSuccess/.onFailure(fn)` | hooks get `{ task, outcome }`; a throwing hook is logged, never fails the run |
| `.sendOutputTo(path)` / `.appendOutputTo(path)` | child output to a file inside the app (paths outside are refused; lexical check, the schedule is developer code) |
| `.logOutput()` | put the output tail into the logs (off by default, see §6) |
| `.name(id)` / `.description(text)` | the lock identity / the label in `schedule:list` and logs |

Locks go through a small `ScheduleLockStore` (`acquire(key, owner, ttlSeconds)`,
`release(key, owner)`): the same shape as RFC-0006's `QueueLockStore`, so a queue or Redis lock
store can be bound later as `ScheduleLockStoreToken`. The default is the database: table
`schedule_locks (key PK, owner, expires_at BIGINT ms)`, created by `node strut schedule:table` (a
schema-builder migration) or `createScheduleLocksTable(connection)` in tests and scripts.
`acquire` inserts if absent (`ON CONFLICT DO NOTHING` / `ON DUPLICATE KEY UPDATE key = key`), else
takes over an expired lock with a compare-and-set `UPDATE … WHERE expires_at <= now`, then reads the
owner back (MySQL reports found rows, so affected counts aren't trusted). Expired rows are pruned at
the start of each `schedule:run`. A task with a lock option and no usable lock store fails with
`schedule_locks_unavailable` (fail closed: never run without the promised lock).

### 6. Commands

| Command | Does |
|---|---|
| `schedule:run` | run the tasks due this minute; cron calls it every minute (`* * * * * cd /app && node strut schedule:run`). Exit 1 when a task failed |
| `schedule:work` | tick every minute in this process (development, containers); each minute's tick runs independently, so a long task never delays the next minute. SIGTERM/SIGINT: start nothing new, wait for running tasks, exit 0; a second signal exits now (143/130) |
| `schedule:list [--timezone=tz]` | cron, task, next run, options |
| `schedule:test [--name=…]` | run one task now, ignoring its frequency and conditions (still honouring `withoutOverlapping`); asks which when interactive and no name |
| `schedule:table [--force]` | write the `schedule_locks` migration |
| `schedule:clear-locks` | delete the scheduler's locks (after a crash, before they expire); destructive guard |

Logging (ADR-0022): every run logs through the app's logger (`LoggerToken`, child
`{ module: 'schedule' }`): task start, finish (duration, exit code), skips (lock held, condition),
failures (error code, message). A child's output is free text that core redaction (by field name)
can't see, and may quote a connection URL or a token, so by default only its size is logged
(`outputBytes`); `.logOutput()` opts into the 4 KB tail (`debug` on success, with the error on
failure), `sendOutputTo()` keeps it all in a file, and hooks always get it in `outcome.output`
(review finding 3, ADR-0022 "never log secrets by default"). No `console.*` in `src/`.

### 7. Failure scenarios (named up front)

| Scenario | Handling |
|---|---|
| Two servers run `schedule:run` in the same minute | `onOneServer` minute lock: one wins (real-DB race tests) |
| A run crashes holding the overlap lock | the lock expires (`withoutOverlapping(minutes)`); `schedule:clear-locks` frees it now |
| Lock store down / table missing | that task fails with `schedule_locks_unavailable`; other tasks still run |
| Child never exits | `.timeout()` SIGTERM → SIGKILL; spawn errors (ENOENT, EMFILE) count as failures, never crash |
| Closure throws / rejects / never settles | failure logged and hooks run; timeout aborts the signal |
| Hook throws | logged, the task outcome stands |
| SIGTERM during `schedule:work` | drain: no new ticks, running tasks finish (bounded by their timeouts) |
| DST gap / repeated hour | §4 rules; tests in several zones |
| Clock skew between servers | `onOneServer` keys on the due minute and holds the row for 1 h, so skew under an hour can't double-run |
| A bad cron / time zone / time string | refused when the schedule is built, with the task named |

## Status (2026-11-27)

### Done (all uncommitted in the worktree `C:\personal_projects\strutvane-work\fw-scheduler`)

- **Design** above (§1–§7), implemented as written.
- **`src/schedule/`** (one concept per file):
  - `cron.ts` (parser, Vixie day rule; `*` and `a/s` in day-of-week stop at Saturday, `7` still means Sunday),
  - `zoned.ts` (Intl wall clock, `instantsFor` gap/repeat),
  - `due.ts` (`isDue` with the DST rules, `nextRun` per wall-clock day),
  - `task.ts` (`ScheduledTask`: every Laravel frequency helper and option, validation naming the task, freeze),
  - `schedule.ts` (`Schedule`, `defineSchedule`, `buildSchedule`, duplicate identities refused, default zone),
  - `locks.ts` (`ScheduleLockStore`, memory + database stores, `createScheduleLocksTable`, `scheduleLocksMigration`, `ScheduleLockStoreToken`),
  - `runner.ts` (child processes without a shell, SIGTERM→SIGKILL timeout, output tail + files; in-process runs with abort signals),
  - `scheduler.ts` (gates, locks, hooks, logging, background tasks, drain),
  - `worker.ts` (`schedule:work` loop, graceful stop),
  - `app.ts` (`createAppScheduler`, default lock store, the forgotten-`routes/console.ts` warning),
  - `errors.ts` (`ScheduleError`, lowercase codes with hints).
- **Entry** `@strutvane/framework/schedule` (`src/entries/schedule.ts`, package.json `exports`, tsdown entry).
- **Application:** `ApplicationBuilder.withSchedule()`, `app.addSchedule()`, `app.schedules`.
- **Commands** (`src/console/commands/app/schedule.ts`, wired in `createAppCommands`): `schedule:run`, `schedule:work`, `schedule:list`, `schedule:test`, `schedule:table`, `schedule:clear-locks`. `AppCommandDeps.exitIfStillAlive` (set only in `DEFAULT_APP_DEPS`, so in-process tests never end the runner) ends a real CLI process that a stuck task would keep alive.
- **SQLite "database is locked":** `DatabaseScheduleLockStore` retries a busy SQLite file asynchronously (backoff, up to 5 s; each step is idempotent). A driver-wide `busy_timeout` was tried first and reverted after review: `node:sqlite` is synchronous, so it would block the event loop of every process sharing the file (the web server).
- **After the ecosystem-guardian review** (no blockers): output logging made opt-in; the overlap lock is released in `finally` (an unexpected throw can't keep it for a day); stuck callbacks' locks are released when the process exits; timeouts kill the process tree; the late-timeout misreport is guarded; the output tail never starts mid UTF-8 character; `lastDayOfMonth()` is a filter with `*` as day-of-month (so `.weekdays()` after it means AND, and a later day-of-month clears it); `..cache/x.log` is accepted as an output path; the `/schedule` public surface was trimmed (no `runProcess`, `instantsFor`, `matchesDay`…); one error-code list.
- **Tests** (`test/schedule/*`, `test/commands/schedule*.test.ts`, `test/schedule/schedule.test-d.ts`):
  - cron parser: every form, every refusal with its hint, a reference-model property test and two fuzzers;
  - due-check across Berlin, New York, Lord Howe (30-minute DST), Kolkata, Santiago and Apia's skipped day, and a property test of `nextRun` against a minute-by-minute scan of `isDue` near DST transitions;
  - the scheduler in-process (order, background, every skip reason, overlap, lock expiry, one-server, failing store, child processes, timeouts, output files, callbacks, jobs, hooks, logs);
  - the database lock store on MySQL 8.4, MariaDB 11.4, PostgreSQL 18 (Docker), SQLite files and PGlite: races of 6 connections for a free and for an expired lock (one winner every round), and 3 schedulers racing an `onOneServer` task for 12 minutes (one run per minute);
  - the commands in-process (including the default database lock store and `clear-locks`), and in real processes: two `schedule:run` processes started together on SQLite / PostgreSQL / MySQL never both run the `onOneServer` task; a `command()` task starts the real `node strut`; `schedule:work` and SIGTERM (POSIX only; in-process on Windows).

### Results (Windows 11, Node 24, Docker running MySQL 8.4 / MariaDB 11.4 / PostgreSQL 18; agent-reported until the coordinator re-runs)

- Plain `npm ci` (exit 0), then `npm run ci` **3× in a row, all exit 0**, on the final code (after the review fixes): each **204 test files, 3,501 passed / 20 skipped** (the skips are POSIX-only and engine-specific cases, including this branch's two SIGTERM process tests and one PGlite case), vitest 532 s / 469 s / 456 s. Coverage all files 96.44 / 90.81 / 97.31 / 97.42 (statements / branches / functions / lines); `src/schedule` 98.9 / 94.5 / 99.2 / 99.5. Lint, typecheck, build and `smoke-dist` pass inside the gate. Logs: `C:\personal_projects\strutvane-work\fw-scheduler-gate{1,2,3}.log`.
- Real-engine lock suite (`test/schedule/locks.test.ts`, `STRUTVANE_TEST_DOCKER=require`): 37 passed, 1 skipped (PGlite has one connection) on MySQL, MariaDB, PostgreSQL, SQLite files and PGlite.
- Test containers were removed after each run (including one gate run I stopped mid-way to apply the review fixes: its three containers, named with that run's PID, were removed by exact name).

### Failures seen on the way (all fixed)

- `*` / `a/s` in day-of-week expanded to 7 (Sunday) through `a/s` (caught by the parser property test).
- `app.config()` throws for unknown keys; the default time zone lookup now treats that as unset.
- `schedule:run --json` stdout also carries the core logger's JSON lines (pre-existing for every command); the process tests read the trailing envelope.

### Not done / follow-ups

- **Divergence from RFC-0006, to record in the hub (needs the coordinator / the lead; not done here):**
  - RFC-0006 §5 says the scheduler's `withoutOverlapping`/`onOneServer` *reuse the queue's lock store* (`QueueLockStore` in `/contracts`, table `queue_locks`); §14 says due tasks *dispatch onto the queue (or run inline for commands)*.
  - This branch instead has its own `ScheduleLockStore` (same shape, not in `/contracts`), its own table `schedule_locks` and token `ScheduleLockStoreToken`, and runs `command()` tasks as **child processes** (in-process commands would shut down the scheduler's own app, see §2). Reason: `v2/queues` is unmerged, and the scheduler must work without queues.
  - Proposed resolution (an "amended 2026-11-27" note on RFC-0006 §5/§14, or a CONSISTENCY decision): after `v2/queues` merges, make `ScheduleLockStore` an alias of the contracts `QueueLockStore`, share one database lock-store implementation with the table name as a parameter (today the compare-and-set logic exists in both branches), and keep the separate `schedule_locks` table or bind the queue's store, whichever the lead prefers.
- **Queue integration:** `job()` takes anything with `dispatch()`; once `v2/queues` merges, `schedule.job(Job.with(data))` works as is.
- **Logging channel:** the core logger writes JSON lines to stdout, so `schedule:run --json` prints log lines before the envelope (same as every command today). ADR-0022's channels (`storage/logs`, `v2/logging`) fix this when merged; the scheduler only uses `LoggerToken`.
- **Skeleton:** add `routes/console.ts` (`defineSchedule`) and `.withSchedule(schedule)` to `strutvane-skeleton`'s `bootstrap/app.ts`, plus `schedule_locks` to its migrations or a `schedule:table` note in its README (not done here: other repo).
- **Hub docs (must land with this change when it is committed; ECOSYSTEM §4.2):**
  - `docs/17-integration-map.md` §3, new token row: `ScheduleLockStoreToken`, provided by the framework (default: the `schedule_locks` table on the app connection), may be replaced by `@strutvane/redis`; without a usable store, lock tasks fail with `schedule_locks_unavailable`.
  - Blueprint §2.2 lists `schedule:list/run/work`; add `schedule:test`, `schedule:table`, `schedule:clear-locks`.
  - RFC-0006: the amendment note above. No file in `src/contracts` changed.
- **Known limits (documented in the README):** on POSIX the child runs in its own process group, so a terminal Ctrl+C reaches `schedule:work` (which drains) but not the children directly; a second Ctrl+C exits at once and leaves running children to finish on their own. On Windows `exec()` can't start `.cmd`/`.bat` files without a shell. Lock expiry uses each server's clock.
- **Other review nits not taken:** none of substance; all should-fixes 3–7 and the nits are done, 1–2 are hub work (above).
- **Not offered (on purpose):** sub-minute tasks (`everySecond`), `schedule:interrupt`, `emailOutputTo` (needs mail), `pingBefore`/`thenPing` (can be hooks with the HTTP client).
