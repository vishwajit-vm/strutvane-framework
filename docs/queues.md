# Queues (RFC-0006)

> Part of the [`@strutvane/framework` reference](../README.md#documentation). On the docs site: [Queues](https://strutvane-docs.vercel.app/docs/latest/queues/).

Jobs live in `app/jobs/` and are found by name, never by file path; only plain JSON data travels, signed with a key derived from `APP_KEY`:

```ts
// app/jobs/send-welcome-email.ts
import { defineJob } from '@strutvane/framework/queue'

export const SendWelcomeEmail = defineJob({
  name: 'send-welcome-email',
  tries: 3,
  backoff: [10, 60, 300],
  timeout: 30,
  unique: { key: (data) => data.userId, for: 600 },
  async handle({ userId }: { userId: string }, ctx) {
    // ctx.jobId (an idempotency key), ctx.attempt, ctx.signal (aborted on timeout), ctx.release(s), ctx.fail()
  },
})

await SendWelcomeEmail.dispatch({ userId: user.id })
await SendWelcomeEmail.with({ userId }).delay(60).onQueue('emails').afterCommit().dispatch()
await Bus.chain([Resize.with({ id }), Publish.with({ id })]).onFailure(Notify.with({ id })).dispatch()
```

- **Registering jobs:** workers (`queue:work`, `queue:retry`) import every file under `app/jobs/` and register its `defineJob` exports. A job kept elsewhere (a package's) is registered in a provider's `boot()` with `app.make(QueueManagerToken).jobs.register(Job)` (`QueueManagerToken` from `@strutvane/framework/queue`; the manager is bound after every provider's `register()`). A payload naming a job the worker doesn't know fails with `queue_job_unknown`, whose hint says exactly this.
- **Drivers:** `database` (the default: `node strut queue:table && node strut migrate`), `sync` (runs at dispatch; the default under `APP_ENV=testing`), `memory`, and add-on drivers such as `@strutvane/redis` (`registerQueueDriver`). Choose with `QUEUE_CONNECTION` or `config/queue.ts` (`default`, `connections`, `failed`, `maxPayloadBytes`).
- **Delivery is at-least-once.** A worker reserves a job for `retryAfter` seconds (90 by default) and acknowledges it when done. Every job `timeout` must be at most `retryAfter - 5`: the 5 s margin covers the work before the handler and the grace a timed-out handler gets. The worker renews the reservation just before the handler and before `failed()`, and when a reservation can't be renewed it leaves the job for its next delivery instead of running it. Two workers never reserve one job at the same time, and a crashed worker's job comes back by itself. A job that keeps crashing its worker is failed once its tries are used up.
- **A job that finished never runs again.** The worker records each finished job id (succeeded or failed for good) in the `queue_completed` table before it acknowledges the job, and keeps the records for 7 days (`completed: { retentionDays }` in `config/queue.ts`). A later delivery of the same id (a crash between recording and acknowledging, or the same signed payload written back into the queue) is not run again: only its follow-ups (the next chain step, batch bookkeeping) are completed. A job that became available longer ago than the retention is moved to the failed jobs (`queue_job_expired`) instead of run; `queue:retry` can still run it.
- **Payloads** must be plain data (no `Date`, class instances or functions), at most 64 KiB, with no secret-looking keys (`password`, `token`…): pass ids and load the rest in the handler. An edited, unsigned or unknown job is moved to the failed jobs without running.
- **Tenancy:** the dispatching tenant is restored around the handler and its `failed()` hook, so tenant scopes and row-level security apply as in the request. Unique-job locks are per tenant.
- **Timeouts:** JavaScript can't kill a promise, so on timeout `ctx.signal` is aborted and the handler gets a 5 s grace. One that stops is retried or failed as usual; one that doesn't is abandoned *still reserved* (no second attempt can start beside it), and `queue:work` exits with code 2 so its supervisor starts a clean process; the job comes back after `retryAfter`. The schema check before the handler and the `failed()` hook have the same deadline: a hook that never stops is given up on, the job is still recorded as failed, and the worker exits with code 2. The schema check and the hook run in the app scope and the job's tenant, like the handler. Pass `ctx.signal` to `fetch` and long loops. On the `sync` connection a timed-out attempt is final, and its `failed()` hook runs only once the handler has stopped.
- **A worker survives a bad turn:** a database failover, an unreadable outbox or a failed-job store that can't be written is logged (`queue.worker.error`) and the worker backs off (up to a minute) and carries on. When a next chain step or batch update can't be written (`queue_chain_push_failed`, `queue_batch_update_failed`), the job that ran is not undone: after a database or driver error it comes back 10 s later to finish only those steps; after a permanent one (a job renamed in a later deploy) it is reported and acknowledged. A unique lock that can't be released runs out on its own. Errors kept in the failed jobs and the logs have secret-looking values redacted (`password=…`, URL credentials, `Bearer` tokens).
- **Commands:** `queue:work [connection] [--queue=high,default] [--sleep] [--timeout] [--memory=512] [--max-jobs] [--max-time] [--stop-when-empty] [--once]` (`--once`: the next job, if there is one, then stop; `--max-time` counts seconds of work from when the worker starts, after the app has booted, like Laravel; it also stops a worker that is waiting or resting, within a second of the limit, and never starts a job past it, while a running job finishes) stops gracefully on SIGTERM/SIGINT (the running job finishes first) and when `queue:restart` writes a new marker; `queue:failed`, `queue:retry <id…|all>` (re-signed as a new job with an id derived from the failed one; a record that doesn't verify is reported and kept), `queue:forget <id>`, `queue:flush [--hours]`, `queue:clear`, `queue:prune-batches`, `queue:prune-outbox`. When the database driver's tables don't exist yet, `queue:work` and `queue:failed` stop with exit code 3 and `queue_tables_missing` (hint: `node strut queue:table`, then `node strut migrate`), not an internal error.
- **Batches:** `Bus.batch(rows.map((row) => ImportRow.with(row))).name('import').allowFailures().onSuccess(Done.with(x)).onFailure(Failed.with(x)).onFinish(Cleanup.with(x)).dispatch()` (Laravel's `then`/`catch`/`finally`: a builder with a `then` method would be a thenable) resolves to the batch id; `Bus.findBatch(id)` shows progress, and a job sees `await ctx.batch()` (`cancelled`…). Callbacks are jobs, never closures; each runs once even when a member is delivered twice, and they are pushed before the batch is marked finished, so a worker that stops in between doesn't lose them. Batch members follow `afterCommit` and `viaOutbox` like single dispatches; a rollback cancels the batch.
- **The transactional outbox:** `Job.dispatch(data, { viaOutbox: true })` (or `Job.with(data).viaOutbox().dispatch()`) writes the job in your database transaction, so it exists exactly when your data committed; workers relay due rows to their queue when idle, and at least every 5 s while busy, routed by the signed job only (a row that doesn't verify goes to the failed jobs). A unique job's lock is given back when the transaction rolls back.
- **Not yet:** class-based jobs (RFC-0006 §1.2) and `maxExceptions`.
