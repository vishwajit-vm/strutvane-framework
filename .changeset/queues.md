---
'@strutvane/framework': minor
---

Queues (RFC-0006): `defineJob` jobs with retries and backoff, timeouts, unique jobs, chains,
batches, the transactional outbox, `afterCommit` dispatch and the tenant restored in the worker;
signed plain-data payloads (no code, no secrets); the `database` driver (SQLite, MySQL, MariaDB,
PostgreSQL), plus `sync` and `memory`; failed jobs; `config/queue.ts` and `QUEUE_CONNECTION`; the
`Queue` and `Bus` facades; `node strut queue:table`, `queue:work`, `queue:restart`,
`queue:failed`, `queue:retry`, `queue:forget`, `queue:flush`, `queue:clear`,
`queue:prune-batches` and `queue:prune-outbox`; `Connection.afterCommit()` (with an `onRollback`
callback); the `@strutvane/framework/queue` subpath, and `queueDriverContract` on `/testing` for
add-on drivers.

Robustness: a handler that outlives its timeout and grace is abandoned still reserved (never two
attempts side by side) and `queue:work` exits with code 2, also when the handler keeps the process
alive; the worker survives database errors by backing off; chain and batch follow-ups that fail
never undo the job that ran; unique locks are per tenant; a copied jobs row, an edited
`failed_jobs` column or a number JSON can't represent never steers a job.

Reservations and finished jobs: a job `timeout` must be at most the connection's `retryAfter`
minus 5 seconds; the worker renews the reservation before the handler and before `failed()`, and
leaves a job for its next delivery when the reservation can't be renewed. Finished job ids are
recorded in the new `queue_completed` table (7 days by default, `completed.retentionDays`) before
acknowledging, so a later delivery of the same id doesn't run again and only completes its
follow-ups; older jobs are moved to the failed jobs as `queue_job_expired`. `queue:retry`
re-signs the job as a new one with an id derived from the failed one, and reports (and keeps) a
record that doesn't verify. The schema check and `failed()` run in the job's scope and tenant
with a deadline; a check that fails for a reason other than invalid data is retried. Batch
callbacks are pushed before the batch is marked, members that couldn't be followed up come back
to finish, and batch members respect `afterCommit` and `viaOutbox`. A savepoint that rolls back
drops exactly its own `afterCommit` callbacks. Jobs run only on the queue and connection they
were signed for, and the outbox relay routes by the signed job. Errors stored for failed jobs are
redacted and bounded. A lock that can't be released never fails a job that ran.
