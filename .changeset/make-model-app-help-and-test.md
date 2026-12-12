---
"@strutvane/framework": patch
---

`node strut make:model` in an app now writes the feature test its `--test` flag (on by default) promised: `tests/feature/post.test.ts`, which boots the app in-process and imports the new model, like `make:test Post --model=Post` (an existing test is kept; `--no-test` leaves it out). `node strut help make:model` now starts with what the command does in an app (model, migration, factory, seeder, policy, feature test; the columns go in the migration) and its first examples are an app's; the field specs (`title:string[200]:required`, …), which only v1 projects (`strutvane.config.ts`) accept, follow, marked as such.
