---
'@strutvane/framework': minor
---

devkit: `installTenancy(ctx)`, `readAppTenancy(fs)` and `tenancyFromSource(text)`, one reader of `config/tenancy.ts` for every add-on installer (framework#151). It accepts the JSON-style form the installer writes (`"enabled": true`) as well as bare keys, ignores comments, honours `--tenancy` / `--no-tenancy`, and only ever returns a plain lowercase column name. `node strut make:*` now uses the same reader.
