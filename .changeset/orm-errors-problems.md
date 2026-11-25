---
'@strutvane/framework': minor
---

ORM errors a request can cause are RFC 9457 problems with lowercase codes, never a 500 and never the ORM's message (acceptance FW-10). A duplicate unique value written anywhere (`Model.create()`, `save()`, the CRUD API) is a 422 `validation_failed` with a `unique` issue on the column on SQLite, PostgreSQL, MySQL and MariaDB (409 `conflict` when the engine doesn't name the index); a dangling foreign key is a 422 `not_found` issue on the column, and deleting a referenced row a 409 `record_in_use`. `ModelNotFoundError` → 404, `TenantRequiredError` → 403 `tenant_required`, `MassAssignmentError` → 422 `unknown_field`, `CastError` → 422 `invalid`, and `OrmUsageError` `unknown_column` → 400 `bad_request`, `invalid_tenant_id` → 400 `invalid_tenant_id` (both new codes, with catalog messages). New exports: `UniqueViolationError`, `ReferenceViolationError`.
