/**
 * Queued notifications on the framework's queue (RFC-0006 §14; notifications design in NEXT.md).
 *
 * The notifications module only knows {@link NotificationQueueToken}; the queue module only knows
 * jobs. This file connects them when both are in the app, so neither imports the other: a
 * notification class with `static queue = { … }` makes `notify()` hand one plain-JSON
 * {@link QueuedNotification} per notifiable and channel to the token, which dispatches the framework
 * job `strutvane.notification.send`. A worker runs that job by handing the payload back to
 * `NotificationManager.deliverQueued()`, which rebuilds the notification from its **registered**
 * type (never from code in the payload), loads the notifiable, restores tenant and locale, and
 * delivers that one channel with the same notification id (a retried `database` delivery writes
 * the same row).
 *
 * Failure scenarios:
 * - A provider bound its own `NotificationQueueToken` (an add-on queue): it wins; nothing is bound
 *   or registered here.
 * - The payload is not plain JSON, or has a secret-looking key: the queue refuses it at dispatch
 *   (`queue_payload_*`), so `notify()` fails loudly instead of storing it.
 * - The job runs in a worker that never registered the notification type: `deliverQueued` fails
 *   with `unknown_notification`, the job is retried / failed like any other (no code is loaded).
 *
 * @module
 */
import type { Container } from '../core/container.ts'
import { NotificationManagerToken } from '../notifications/manager.ts'
import { NotificationQueueToken, type QueuedNotification } from '../notifications/queue.ts'
import { QueueManagerToken } from '../queue/config.ts'
import { type DispatchOptions, defineJob, JobCall } from '../queue/job.ts'

/** The framework job that delivers one queued notification channel. */
export const NOTIFICATION_JOB_NAME = 'strutvane.notification.send'

/**
 * Bind {@link NotificationQueueToken} to the app's queue and register the delivery job, unless a
 * provider bound its own queue for notifications. Call after the queue and notifications are bound.
 *
 * @example
 * bindNotificationQueue(app.container)
 * await notify(user, new InvoicePaid(data)) // InvoicePaid has `static queue = { queue: 'mail' }`
 */
export function bindNotificationQueue(container: Container): void {
  if (container.has(NotificationQueueToken) || !container.has(QueueManagerToken)) return
  // One definition per app: its handler reaches this app's manager, never another app's.
  const job = defineJob<QueuedNotification>({
    name: NOTIFICATION_JOB_NAME,
    async handle(data) {
      // deliverQueued checks the payload again (shape, type, data rules) before using it.
      await container.make(NotificationManagerToken).deliverQueued(data)
    },
  })
  // Registered now, so a worker (`queue:work`) knows the job without resolving the token.
  container.make(QueueManagerToken).jobs.register(job)
  container.value(NotificationQueueToken, {
    enqueue: async (queued: QueuedNotification): Promise<void> => {
      await container
        .make(QueueManagerToken)
        .dispatch(new JobCall(job, queued, dispatchOptions(queued)))
    },
  })
}

/**
 * The queue routing a notification class asked for (`static queue`), and its `afterCommit`.
 *
 * `afterCommit` is passed only when it is `true`. A deferred notification already reaches here
 * after the commit (the manager waits for it), so `true` changes nothing then; `false` is *not*
 * passed, because it would override a queue connection configured with `afterCommit: true` and
 * push a job (to Redis, say) for data that may still roll back. Leaving it out lets the
 * connection's own default decide: the safer of the two always wins.
 */
function dispatchOptions(queued: QueuedNotification): DispatchOptions {
  const { connection, queue, delaySeconds } = queued.options
  return {
    ...(queued.afterCommit ? { afterCommit: true } : {}),
    ...(connection === undefined ? {} : { connection }),
    ...(queue === undefined ? {} : { queue }),
    ...(delaySeconds === undefined ? {} : { delay: delaySeconds }),
  }
}
