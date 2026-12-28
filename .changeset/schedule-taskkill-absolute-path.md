---
"@strutvane/framework": patch
---

Scheduler: on Windows, a timed-out task's process tree is stopped with `taskkill` run by its absolute path in `%SystemRoot%\System32`.
