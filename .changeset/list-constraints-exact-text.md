---
"@strutvane/framework": patch
---

List constraints compare text the same way as policy checks on MySQL and MariaDB (case- and accent-sensitive) (#85).

- **What changed.** A list condition from a policy's `viewScope`, a controller's `indexConstraints` or the role-map list path (`generatedResources: 'role-map'`) now compares a text column under the binary collation that policy filters already use (`utf8mb4_0900_bin` on MySQL, `utf8mb4_nopad_bin` on MariaDB). The server's default collations fold case and accents, so `title = 'a'` also listed rows titled `A` or `á` that the policy's own `view` then refused. PostgreSQL and SQLite already compared text exactly and are unchanged, and so are number, boolean and UUID columns.
- **Upgrading.** If an app-written `viewScope` or `indexConstraints` on MySQL or MariaDB relied on case-insensitive matching (for example comparing a text column with a value in another case), it now gets exact matches only: compare with the stored value, or normalise both sides with a cast.
- Request filters (`?filter[...]`) and `Builder.where()` are unchanged: the column's collation still decides there.
- Tested by a new property suite comparing the role-map list conditions with the in-memory evaluator on MySQL 8.4, MariaDB 11.4, PostgreSQL 18, PGlite and SQLite.
