---
'@strutvane/framework': minor
---

devkit: `installTenancy(ctx)` (and its `InstallTenancyContext` type), the one answer an add-on installer needs before it writes a table (framework#151): `undefined` for no teams, else `{ column }` for `t.tenant(column)`. `--no-tenancy` / `--tenancy` (the boolean `tenancy` answer) win; `--tenancy` keeps the column `config/tenancy.ts` names, even while it still says `enabled: false`, else `tenant_id`. Without a flag it is 0.6.0's `readAppTenancy(ctx.fs)`: quoted (`"enabled": true`, what the installer writes) and bare keys alike, comments ignored, `config/index.ts` followed, and `tenancy_unreadable` when the answer can't be read for certain, so the installer asks for the flag instead of guessing. It reuses that reader, so add-ons, the framework's `make:*` generators and the runtime agree.
