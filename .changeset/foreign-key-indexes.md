---
"@strutvane/framework": patch
---

Every foreign key now has an index on PostgreSQL and SQLite (#192). `t.foreignId('patient_id').constrained()` (and the composite keys between tenant tables) created the constraint but no index, so joins, `filter[patient_id]` and every `ON DELETE` check on the parent scanned the whole child table. MySQL and MariaDB already index foreign keys themselves. `migrate` now adds a plain index named like the constraint (`posts_author_id_foreign`, as InnoDB names its own) over the constraint's columns. It leaves the index out when one of the app's indexes already leads with those columns, drops it (`DROP INDEX IF EXISTS`) when a later migration adds such an index, and creates it again when that index is dropped. MySQL and MariaDB SQL is unchanged.

Migrations that already ran are unaffected: the index lives in the compiled SQL only, so migration checksums stay the same, and the drift check accepts the index whether or not it exists. Tables migrated on PostgreSQL or SQLite with 0.8.1 or earlier don't get the index retroactively; `docs/database.md` says how to add it. `node strut migrate` regenerates `.strutvane/sql/*.postgres.sql` and `*.sqlite.sql` with the new `CREATE INDEX` lines.
