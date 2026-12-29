---
'@strutvane/framework': patch
---

`--dry-run` never runs a command for real any more (A-02, #124). `migrate:rollback`, `migrate:reset`, `migrate:refresh`, `migrate:fresh` and `db:seed` ignored the flag and changed the database. The fix covers the whole class: a command receives `--dry-run` only when it declares `supportsDryRun: true` (new optional field on command definitions), and the runner refuses it for every other command before `run` is called (`dry_run_unsupported`, exit 2, nothing changed). This applies to built-ins, the framework's database commands, and commands from packages and the app. The generators, `add`, `remove`, `install:<name>`, `design:use`, `key:generate`, `registry:build` and `upgrade` already honoured the flag and declare it. Database previews stay `migrate --pretend` and `migrate:rollback --pretend`. `node strut help <command>` (and its `--json`, as `supportsDryRun`) shows which commands accept the flag.

Upgrade note for package authors: a contributed command that already honours `ctx.globals.dryRun` should add `supportsDryRun: true`. Until it does, `--dry-run` is refused for it, which is safe: nothing runs.
