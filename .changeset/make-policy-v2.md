---
'@strutvane/framework': minor
---

`node strut make:policy <Model>` works in migration-first apps and writes a class policy (`--template default`, `owner` or `readonly`). Generated policies pair `view()` with `viewScope()`, so the CRUD API lists exactly the rows `view()` allows; the `owner` template's comment describes what the API enforces (list scope in the database, a re-check after every write).
