---
"@strutvane/framework": patch
---

File log channels (`single`, `daily`) create new log files with mode `0o640` and refuse to write when the log file itself is a symbolic link, not a regular file, or has a second hard link, with an error that names the file. The log viewer's readers and `log:tail` skip such a file. POSIX opens files with `O_NOFOLLOW` (and `O_NONBLOCK`, so a FIFO fails at once). Windows has no such flag, so it checks with `lstat` before opening and confirms after opening that the handle is the file at the path. A linked directory on the way (such as `storage/logs`) is still followed. The shared guard is `src/support/safe-file.ts`.
