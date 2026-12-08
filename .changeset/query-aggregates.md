---
"@strutvane/framework": minor
---

Query builder aggregates (RFC-0014, first slice): `sum()`, `avg()`, `min()`, `max()` and `count(column)` next to `count()`. Integer and decimal sums come back as exact decimal text at the column's scale (`"1250.50"`), so money never rounds through a JavaScript number; averages of integer and decimal columns are computed exactly with `scale + 4` decimals, identical on every engine. Aggregates are scoped exactly like `get()` (tenant, soft deletes, global scopes), refuse hidden columns with the same answer as a missing one, and refuse columns of the wrong kind with `not_aggregatable` (HTTP 400).
