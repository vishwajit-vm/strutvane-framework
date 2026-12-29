# Scheduler

> Part of the [`@strutvane/framework` reference](../README.md#documentation). On the docs site: [Task scheduling](https://strutvane-docs.vercel.app/docs/latest/scheduling/).

Laravel's task scheduling (`@strutvane/framework/schedule`). Declare tasks in `routes/console.ts` and register them in `bootstrap/app.ts`; one cron entry runs them all:

```ts
// routes/console.ts
import { defineSchedule } from '@strutvane/framework/schedule'

export default defineSchedule((schedule) => {
  schedule.command('queue:prune-batches', ['--hours=48']).daily().onOneServer()
  schedule.command('reports:send').weekdays().at('08:00').timezone('Asia/Kolkata').withoutOverlapping()
  schedule.call('prune-temp', async ({ signal, log }) => { /* … */ }).everyFifteenMinutes()
  schedule.exec('pg_dump', ['--file', 'storage/backup.sql']).dailyAt('2:00').timeout(600)
})

// bootstrap/app.ts
import schedule from '../routes/console.ts'
export default Application.configure({ basePath }).withConfig(config).withSchedule(schedule).create()
```

```text
* * * * * cd /path/to/app && node strut schedule:run   # crontab: every minute
```

- **What runs.** `command(name, args)` starts `node strut name …args` in a child process (cwd = the app, **no shell**: arguments are an array, never interpreted); `exec(file, args)` runs any program the same way; `call(name, fn)` runs a function in-process, as the app (facades work), with `{ app, signal, log }`; `job(Job.with(data))` queues a job (anything with `dispatch()`, so the scheduler doesn't depend on the queue). Packages add tasks with `app.addSchedule((schedule) => …)` in a provider. On Windows, `exec()` needs a real executable: without a shell, Node refuses `.cmd`/`.bat` files such as `npm`, so run `node` with the script instead.
- **When.** `cron('m h dom mon dow')` (five fields, names, `7` = Sunday, `@daily`-style aliases; seconds and Quartz syntax are refused with a hint) and Laravel's helpers: `everyMinute` … `everyThirtyMinutes`, `hourly`, `hourlyAt`, `everyTwoHours` …, `daily`, `dailyAt`, `at`, `twiceDaily`, `weekly`, `weeklyOn`, `monthly`, `monthlyOn`, `twiceMonthly`, `lastDayOfMonth`, `quarterly`, `yearly`, `yearlyOn`, `weekdays`, `weekends`, `mondays` … `sundays`, `days([…])`, `between`, `unlessBetween`. They compose: `.weekdays().at('8:00')` is `0 8 * * 1-5`. The resolution is one minute (no `everySecond`).
- **Time zones and DST.** Each task reads its frequency in `.timezone()`, else `app.schedule_timezone`, else `app.timezone`, else UTC. On DST nights a fixed-time task (hour field restricted) runs **once**: a time skipped by spring-forward runs at the first minute after the jump, a time repeated by fall-back runs only the first time. Wildcard-hour tasks (`everyFifteenMinutes`, `hourly`) follow real time.
- **Options.** `withoutOverlapping(minutes = 1440)` skips while the last run still holds its lock (the lock expires, so a crash never blocks a task forever); `onOneServer()` lets one server per minute run it; `when()`/`skip()`, `environments(…)`, `evenInMaintenanceMode()` (otherwise tasks skip while the app is `down`), `runInBackground()` (the next due task starts at once), `timeout(seconds)` (a child process and **everything it started** get SIGTERM, then SIGKILL: on POSIX the child leads its own process group, on Windows `taskkill /T /F` ends the tree; a grandchild that ignores SIGTERM gets SIGKILL with the rest of the group after the grace; the same `killProcessTree()` is public for packages that run programs; `call`/`job`: the signal aborts and the run counts as failed), `logOutput()`, `before`/`after`/`onSuccess`/`onFailure` hooks, `sendOutputTo`/`appendOutputTo` (inside the app only; new files get mode `0o640`; a symbolic link, anything but a regular file, or a file with a second hard link at the path is refused, with a warning in the logs, and the task still runs; `sendOutputTo` empties the file only after that check), `name()`, `description()`.
- **Locks** live in the `schedule_locks` table: `node strut schedule:table && node strut migrate`. Taking one is atomic on SQLite, PostgreSQL, MySQL and MariaDB (insert if absent, else a compare-and-set takeover of an expired row, then the owner is read back). A task that asked for a lock and can't get one from the store fails with `schedule_locks_unavailable` instead of running unlocked. Bind `ScheduleLockStoreToken` for another store (Redis). Lock expiry uses each server's clock, so keep servers in sync (NTP) to well within a lock's lifetime. On SQLite, a lock step that meets "database is locked" (another process writing) retries for up to 5 s without blocking the event loop.
- **Commands.** `schedule:run` (the cron entry; exits 1 when a task failed), `schedule:work` (ticks every minute in the foreground, for development and containers; SIGTERM lets running tasks finish, a second signal stops at once), `schedule:list [--timezone=…]` (each task's next run), `schedule:test [--name=…]` (run one now), `schedule:table`, `schedule:clear-locks` (after a crash; destructive guard).
- **Logs.** Each run logs start, finish (duration, exit code), skips and failures through the app's logger (`module: schedule`). Child output is free text that log redaction (by field name) can't see, so by default only its size is logged (`outputBytes`); `.logOutput()` adds the last 4 KB (at `debug` after a success, with the error after a failure), and `sendOutputTo()` keeps all of it in a file. Hooks always get the tail in `outcome.output`.
