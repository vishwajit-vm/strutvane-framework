---
"@strutvane/framework": patch
---

Framework bookkeeping tables are treated as internal: the migrations written by `queue:table`, `notifications:table` and `schedule:table` now create their tables with `{ internal: true }` (`schedule_locks` also `{ global: true }`, like the cache tables), and the default names `notifications`, `schedule_locks`, `queue_locks`, `queue_outbox`, `queue_completed` and `job_batch_jobs` join `INTERNAL_TABLES`. Like `jobs` and `cache`, they get no generated resource, sidebar entry or auto resource controller, also when renamed in config.
