---
"@strutvane/framework": patch
---

SQLite: a migration that adds or drops a foreign key column on a table other tables point at (`t.foreignId('warehouse_id').constrained()` with `dropConstrainedForeignId` in `down()`) no longer breaks `migrate` and `sync`. The table rebuild runs as SQLite documents it: foreign keys off outside the transaction, `PRAGMA foreign_key_check` before the commit (any broken reference rolls the migration back), foreign keys back on. Rows in the tables that point at it are kept, whatever their `ON DELETE` rule.
