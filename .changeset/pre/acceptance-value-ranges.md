---
"@strutvane/framework": patch
---

Values a column can't hold are a 422 on the field on every engine, never a 500:

- The generated validation checks a decimal's digits before and after the point against its `precision` and `scale` (`too_big`), and a `t.integer()` value against the signed 32-bit range it has on PostgreSQL and MySQL (`too_big` / `too_small`). The ORM's casts refuse the same values (`CastError`), for writes that skip the API.
- New `ValueViolationError` (exported from `@strutvane/framework/database`): an engine's CHECK, out-of-range or too-long error on a write becomes a 422 `validation_failed` with an `invalid` issue on the columns the engine named.
- New `ResourceField.precision` / `scale` (optional).
