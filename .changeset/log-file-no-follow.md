---
"@strutvane/framework": patch
---

File log channels (`single`, `daily`) refuse to write when the log file itself is a symbolic link or not a regular file, with an error that names the file. POSIX opens the file with `O_NOFOLLOW` (and `O_NONBLOCK`, so a FIFO fails at once); Windows, which has no such flag, checks with `lstat` before opening and confirms after opening that the handle is the file at the path. A linked directory on the way (such as `storage/logs`) is still followed.
