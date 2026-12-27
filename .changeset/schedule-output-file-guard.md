---
"@strutvane/framework": patch
---

Scheduler: `sendOutputTo` / `appendOutputTo` open the output file through the same guard as the log files. New files get mode `0o640`; a symbolic link, anything but a regular file, or a file with a second hard link at the path is refused with a warning in the logs, and the task still runs. `sendOutputTo` empties an existing file only after that check.
