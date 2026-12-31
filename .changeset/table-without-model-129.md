---
"@strutvane/framework": patch
---

Fix (framework#129): a table that no model maps to, such as a `product_tag` pivot created in the same migration as `tags`, got no API, no screen and no link editing, and nothing said so. `node strut permissions` even listed it as "admins only (generated controller)". Now `node strut migrate` warns once, on the run where the table first appears. The warning says why the table has no API and prints the model file to create, with its `fillable` and `belongsTo` relations filled in from the migration. A pivot with columns of its own (`note`, `weight`) is a resource of its own, as RFC-0011 decided: once it has a model, its links and their columns are managed through its own API and screen. `node strut models` and `node strut permissions` now report such a table as not served (`served: false` in `models --json`, kind `denied` in `permissions`), and leave it out of the role-map report. Tables that have a model behave exactly as before.
