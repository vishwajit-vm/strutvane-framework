---
"@strutvane/framework": patch
---

`queue:work --max-time` stops on time in every wait (acceptance H-06, issue #33). The `--rest` pause between jobs is now cut to the time left, like the idle sleep and the error back-off already were (`--rest=60 --max-time=5` ran up to a minute late), and the limit is checked again right before a job is reserved, so no job starts past it even when the `queue:restart` read is slow. A running job still finishes, as in Laravel. `queue:work` now prints how long the app took to be ready and how long the worker ran (`app ready in 7.2 s`, `after 0 job(s) in 5.0 s`): `--max-time` counts work time from when the worker starts, after boot, and the acceptance run's 29–36 s were boot time (loading the app's modules on a busy machine), not a late worker.
