---
"@strutvane/framework": patch
---

Queue: a job whose `timeout` doesn't stay 5 s below its connection's `retryAfter` is now reported when the jobs are known, not only refused at each dispatch. After every provider booted (package jobs registered in `boot()`), and in `queue:work` once `app/jobs` is discovered, the app logs one warning per such job with the code `queue_timeout_not_below_retry_after`, the job, the connection, both numbers and the fix. Boot goes on and dispatch still refuses the job. Before, a package that dispatches in the background and catches the refusal (media-library's 300 s conversion on the default 90 s `retryAfter`) failed silently. The fix hint now also says to create `config/queue.ts` when the app has none. (strutvane-media-library#14)
