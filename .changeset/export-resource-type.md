---
'@strutvane/framework': minor
---

Export `resourceTypeOf(table)` from `@strutvane/framework/core`: the permission resource name of a table (`invoice_lines` → `invoiceLine`), so add-ons such as charts and dashboards name a resource exactly as the framework does instead of re-deriving it. The resource catalog, the role-map policy and the CRUD controller now all use this one function. The `type` in the `resource.beforeWrite` hook payload is now derived from the model's table, like the catalog and role maps; it only changes for a model whose `table` option does not match its class name, where it previously disagreed with the permission names.
