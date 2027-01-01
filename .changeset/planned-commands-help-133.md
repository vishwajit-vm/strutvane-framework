---
'@strutvane/framework': patch
---

`node strut` only shows commands a project can use (#133, the rest of A-12).

- **`node strut help <planned>` and `node strut <planned> --help`** (`db:wipe`, `db:shell`, `db:backup`, `db:restore`, `db:pull`, `db:studio`, `migrate:squash`) now answer `framework_command_planned` and exit 1, as running the command does. Before, they printed full help and exited 0, as if the command existed.
- **Applications no longer list `make:resource`, `registry:build` or `registry:watch`.** They work only in `strutvane.config.ts` projects. `node strut list`, `node strut make` and `node strut list registry` leave them out of an application; `node strut help <name>` still explains them, and `strutvane.config.ts` projects list them as before.
- A guard test fails if a framework placeholder is neither planned nor implemented by the framework's own `strutvane.commands`, so a listed command can't again turn out to be missing.
