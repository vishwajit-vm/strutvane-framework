---
'@strutvane/framework': minor
---

Add the task scheduler (`@strutvane/framework/schedule`), Laravel's task scheduling for TypeScript:
`defineSchedule` in `routes/console.ts`, `Application.configure().withSchedule()` and
`app.addSchedule()` for packages; `command()` (a `node strut` child process, no shell), `exec()`,
`call()` (in-process) and `job()` (anything with `dispatch()`) tasks; cron expressions and
Laravel's frequency helpers; per-task time zones with DST-safe due checks; `withoutOverlapping()`
and `onOneServer()` through the new `schedule_locks` table (atomic on SQLite, PostgreSQL, MySQL
and MariaDB, with expiry); `when`/`skip`, `environments`, maintenance mode, `runInBackground`,
`timeout` (stops the whole process tree), hooks, output files and opt-in `logOutput()`; and the commands `schedule:run`, `schedule:work` (graceful
SIGTERM), `schedule:list`, `schedule:test`, `schedule:table` and `schedule:clear-locks`.
