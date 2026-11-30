---
'@strutvane/framework': minor
---

Database connection safety for every connection, the default `DB_*` one and each `DB_<NAME>_*` one (CONSISTENCY #132, ADR-0007 rule 4).

- **TLS.** A server on this machine (loopback host or socket) may use any `DB_SSLMODE`; the local Docker setup (`DB_SSLMODE=disable`) keeps working. In production a server on another machine defaults to `verify-full`, and `disable`/`prefer` are refused unless `DB_UNSAFE_NO_TLS=true`; outside production `prefer` to another machine means `require`. A URL's `host`/`hostaddr`/`socketPath` parameters decide whether the server is on this machine. A URL's own `sslmode`/`ssl-mode`/`ssl` is read as the mode and removed from the URL handed to the driver; other `ssl*` URL parameters are refused.
- **PostgreSQL runtime role.** When a connection opens, a role that is a superuser, has `BYPASSRLS`, is a member of such a role, or owns a tenant table is refused in production (`privileged_database_role`, accepted only with `DB_UNSAFE_PRIVILEGED_ROLE=true`) and logged as a warning elsewhere. A refused engine is closed and checked again on the next statement.
- **Owner credentials for migrations.** `DB_MIGRATION_URL`, or `DB_MIGRATION_USERNAME` and `DB_MIGRATION_PASSWORD` (`DB_<NAME>_MIGRATION_*`), are used by `migrate`, `migrate:*` and `db:seed`, so the runtime role owns nothing. A password without a user is refused.
- **`security:check`** reports `database:<name>`, `database-tls:<name>`, `database-migration-tls:<name>`, `database-role:<name>` and `tenancy:<name>` per connection (`--offline` skips the server checks). `tenancyAudit(db, { column })` takes the app's tenant column (`team_id` works) and counts membership in the owner role as owning.
- The default connection's bad values now fail their first use as `invalid_database_config` (a `BootError` naming the keys), like the extra connections. Connection names whose keys would overlap (`migration`, `test`, `<name>_migration`/`<name>_test` next to `<name>`) are refused.
- New exports: `migrationSettings`, `tlsReport`, `isLoopbackHost`, `inspectRuntimeRole`, `runtimeRoleReasons` and their types (`/database`); `auditConnection`, `AuditDatabase`, `TenancyAuditOptions` (root).
