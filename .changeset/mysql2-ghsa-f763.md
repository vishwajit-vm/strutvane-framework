---
'@strutvane/framework': patch
---

Raise the optional `mysql2` peer dependency floor from `>=3.24.6` to `>=3.27.0` (and test against 3.27.0) for GHSA-f763-mv98-7rv9, a high-severity SQL injection in `mysql2` ≤ 3.24.6 when the server runs with `NO_BACKSLASH_ESCAPES`. The framework pins that SQL mode on every MySQL/MariaDB session, so apps should upgrade: `npm install mysql2@^3.27.0`. The framework's own queries were not affected: they use server-side prepared statements (`execute`), never `mysql2`'s client-side escaping, and the migration DDL writes backslash-bearing literals as hex. Raw `connection.query(sql, values)` calls in an app on an older `mysql2` were exposed.
