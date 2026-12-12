---
"@strutvane/framework": patch
---

`node strut make:model Post` on a model whose table already has a create migration no longer writes a second `create_posts_table` migration, which made every later `migrate` and `migrate:status` fail with "The table "posts" already exists". It keeps the existing migration and says so ("Kept database/migrations/…_create_posts_table.ts: it already creates the posts table …"), and writes only what is missing (for example the policy). A table counts as created when a migration is named `…_create_<table>_table.ts` or calls `schema.create('<table>', …)`. `node strut make:migration create_posts_table` for such a table is refused (exit 4, `migration_exists`) with the command to use instead (`add_<column>_to_posts_table`, `make:seeder`, `make:factory`), and writes nothing. If an app already has such a duplicate (written by an earlier version), the error now names the migration that creates the table and says to delete the duplicate.
