---
'@strutvane/framework': minor
---

0.3 integration of queues, mail, notifications, the scheduler and the cache:

- `Connection.afterCommit(callback, { onRollback })`: one implementation for model events, the queue and notifications. A savepoint that rolls back drops exactly the callbacks registered inside it (whatever order siblings registered theirs in) and runs their `onRollback` (the queue gives a unique-job lock back there). Callbacks still run in the async context they were queued in, failures still make `transaction()` reject after the commit, and a registration after the transaction ended is still refused; a queue dispatch refused that way now rejects and releases its unique lock (a batch is cancelled). New exported type `AfterCommitOptions`.
- Queued notifications (`static queue = { … }`) run on the app's queue: the app binds `NotificationQueueToken` at boot and registers the job `strutvane.notification.send`, which a worker hands to `deliverQueued()`. A provider's own `NotificationQueueToken` still wins. Queued mailables (`Mail.queue()`) still need a provider binding.
- An empty `QUEUE_CONNECTION=` (or a blank `default` in `config/queue.ts`) counts as unset, like every other empty `.env` key (#132): boot falls back to `sync` under `APP_ENV=testing`, else `database`, instead of stopping on a connection called "". A queued notification without its own `afterCommit` keeps the queue connection's `afterCommit` default.
- `schedule.job(Job.with(data))` takes a queue job call and dispatches it through the app's queue; a refused payload fails the task.
- Facades: `Queue`, `Bus`, `Mail` and `Notification` are all real; only `Hash` still says "coming in 0.3".
