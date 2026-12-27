---
'@strutvane/framework': patch
---

Raise the optional `mysql2` peer dependency floor from `>=3.24.6` to `>=3.27.0` (and test against 3.27.0) for GHSA-f763-mv98-7rv9, a high-severity SQL injection in `mysql2` ≤ 3.24.6 when the server runs with `NO_BACKSLASH_ESCAPES`. The framework pins that SQL mode on every MySQL/MariaDB session, so apps should upgrade: `npm install mysql2@^3.27.0`. The framework's own queries were not affected: they use server-side prepared statements (`execute`), never `mysql2`'s client-side escaping, and the migration DDL writes backslash-bearing literals as hex. Raw `connection.query(sql, values)` calls in an app on an older `mysql2` were exposed.

**MySQL 8 sign-in without TLS (framework#70, RFC-0007 amendment 1).** Since `mysql2` 3.26.0 the client no longer asks a MySQL 8 server for its RSA public key over a connection without TLS, which the default `caching_sha2_password` sign-in needs for a full sign-in (after a server restart, for a new account, and for every wrong password). Two new keys, both off unless set, per connection (`DB_<NAME>_…` too), read from `.env` only:

- `DB_SERVER_PUBLIC_KEY`: a PEM file with the server's RSA public key (its `public_key.pem`, or `SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'`). The file is checked when the connection opens: unreadable, not a PEM public key, not RSA, or a private key stops it with `invalid_database_config`, naming the key.
- `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true`: lets the client ask the server for the key. Only for a server on this machine or a network you trust. Anything but `true`/`1`, `false`/`0` or empty is refused, and `node strut security:check` mentions it in its warning for plaintext to another machine.

TLS stays the recommended fix (`DB_SSLMODE=require` or `verify-full`). A socket (`DB_SOCKET`) and MariaDB's default sign-in are not affected. A connection URL's own `allowPublicKeyRetrieval` or `serverPublicKey` parameter is now refused, naming the keys, because mysql2 would apply it over the framework's settings. `migrate`, `migrate:*` and `db:seed` report the failure as `database_public_key_required` (exit 5), with a hint that names the three fixes and the exact keys. They show only the driver's code, never a password or the key.

**Upgrade note:** an app on MySQL 8 without TLS and with `mysql2` 3.26 or later (a fresh install already resolves 3.27) fails to sign in on a cold server cache until it does one of three things. Set `DB_SSLMODE=require`. Or point `DB_SERVER_PUBLIC_KEY` at the server's public key. Or, for a local database only, set `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true`.
