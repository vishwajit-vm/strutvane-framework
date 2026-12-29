---
'@strutvane/framework': patch
---

Fixes from the 2026-12-29 acceptance run (A-12 #133, A-13 #134, A-16 #137, A-17 skeleton#26).

- **`node strut list` shows only commands that exist.** `db:shell`, `db:backup`, `db:restore`, `db:pull`, `db:studio`, `db:wipe` and `migrate:squash` were listed, but no framework release provides them yet, and running one said to upgrade. They are now hidden. Running one answers `framework_command_planned`. The names stay reserved, and `db:wipe` / `db:restore` keep the production guard for whoever implements them. In applications, `make:resource`, `registry:build` and `registry:watch` now say in their descriptions that they are for `strutvane.config.ts` projects.
- **No message shows a raw `{placeholder}` any more.** `make:controller ReportController --resource` without a Report model printed `Model "{model}" does not exist ({path} is missing)`, because the command's own text lost to a catalog entry it couldn't fill. The fix covers the whole class: a failure carrying its own `detail` is shown with that detail whenever the catalog entry needs arguments it doesn't have. The controller message now names `Report`, `app/models/report.ts`, and the way to get a plain controller.
- **The manifest offers restore.** A resource whose table soft-deletes, with a `POST /<path>/{id}/restore` route (resources.gen.ts writes one), now gets `capabilities.restore: true` for an actor whose policy may restore. It was always `false`. A list filter for trashed rows is still to come (#137).
- **A file channel `path` that names a `.log` file works like Laravel's.** `path: 'storage/logs/strutvane.log'` means the `storage/logs` folder with the base name `strutvane`, so the daily file is `storage/logs/strutvane-<date>.log`. Before, it was written inside a folder called `strutvane.log`. An explicit `name` still wins.
