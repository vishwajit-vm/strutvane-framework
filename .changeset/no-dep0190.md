---
"@strutvane/framework": patch
---

`node strut add` and `node strut remove` on Windows no longer print Node's `DEP0190` deprecation warning ("Passing args to a child process with shell option true …"). The package manager is a `.cmd` file there and needs a shell; the CLI now builds that command line itself from the same checked arguments (only characters with no shell meaning are ever allowed), so nothing changes in what runs.
