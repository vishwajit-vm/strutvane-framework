---
'@strutvane/framework': patch
---

Raise the optional `mysql2` peer dependency floor from `>=3.24.6` to `>=3.27.0` (and test against 3.27.0) for GHSA-f763-mv98-7rv9, a high-severity SQL injection in `mysql2` ≤ 3.24.6 when the server runs with `NO_BACKSLASH_ESCAPES`. The framework pins that SQL mode on every MySQL/MariaDB session, so apps should upgrade: `npm install mysql2@^3.27.0`. The framework's own queries were not affected: they use server-side prepared statements (`execute`), never `mysql2`'s client-side escaping, and the migration DDL writes backslash-bearing literals as hex. Raw `connection.query(sql, values)` calls in an app on an older `mysql2` were exposed.

**MySQL 8 sign-in without TLS (framework#70, RFC-0007 amendment 1).** Since `mysql2` 3.26.0 the client no longer asks a MySQL 8 server for its RSA public key over a connection without TLS, which the default `caching_sha2_password` sign-in needs for a full sign-in (after a server restart, for a new account, and for every wrong password). The fixes, in order of preference:

1. **Verified TLS:** `DB_SSLMODE=verify-full` (with `DB_SSL_CA` for a private CA). `DB_SSLMODE=require` also signs in, but it doesn't check the server's certificate, so it only protects against passive listeners.
2. **A pinned key, `DB_SERVER_PUBLIC_KEY`:** a PEM file with the server's RSA public key (its `public_key.pem`, or `SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'`). The file is checked when the connection opens: it must be a regular file of at most 16 KiB holding an RSA public key, and never a private key; otherwise `invalid_database_config` names the key. A refused login while a key is pinned gets a hint to check that the key still matches the server.
3. **`DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true`:** lets the client ask the server for the key. Off by default, and only for a server on this machine or a network you trust. Anything but `true`/`1`, `false`/`0` or empty is refused. `node strut security:check` fails when it is on for plaintext to another machine, in every environment, even with `DB_UNSAFE_NO_TLS`.

Both keys work per connection (`DB_<NAME>_…`), are read from `.env` only, apply to MySQL and MariaDB only, and reach the pool, the version probe, the migration connection and the cancel connection. A socket (`DB_SOCKET`) and MariaDB's default sign-in are not affected.

**Other changes:**
- **MySQL/MariaDB URL parameters:** a URL may carry only `connectTimeout`, `socketPath` and the TLS mode. Every other parameter is now refused, with the parameter named.
- **`DB_SSL_CA`:** read under the same file rules, with a 1 MiB limit.
- **New CLI code:** `migrate`, `migrate:*` and `db:seed` report a sign-in that needs the server's key as `database_public_key_required` (exit 5). Its hint names the fixes with their exact keys and shows only the driver's code, never a password or the key.

**Upgrade notes:**
- An app on MySQL 8 without TLS and with `mysql2` 3.26 or later (a fresh install already resolves 3.27) fails to sign in on a cold server cache until it applies one of the fixes above. For a local database, `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true` is enough.
- A MySQL URL with other query parameters (`charset`, `timezone`, `multipleStatements`, …) must drop them. The framework already sets the character set and time zone on every connection.
