---
"@strutvane/framework": minor
---

Relations come from the model (RFC-0009 as accepted 2026-12-06, acceptance F-11).

**Includes and `resources.json`:**
- Include names and the relations in `.strutvane/resources.json` are now the model's own relation methods. `Order.items()` is `?include=items`; before, the name was derived from the child table and gave 422.
- Many-to-many works: `Product.tags()` (`belongsToMany`) is listed with `kind: "belongsToMany"` and its `pivot`, and `?include=tags` loads the related rows through the pivot under the related model's policy.
- `node strut migrate` decides which methods are relations from the model file's syntax tree (oxc-parser): a plain method without parameters whose whole body is one `return this.belongsTo/hasMany/belongsToMany(…)`. The result is the allow-list in `resources.json`.
- At runtime nothing parses identifiers. An include must be allow-listed, still have the one-`return` shape (an identifier-agnostic check, so minified builds work and a request never runs `sendInvoice()`), and still `describe()` the same relation. Otherwise it is refused with 422 (`include_not_allowed`). Without `resources.json`, nothing is includable.
- **Drift** (a model edited without `migrate`) can't widen includes: the relation is refused and one warning per relation is logged, naming the fix.
- Relations that aren't includable are listed under `skippedRelations` with the reason (`chained`, `shape`, `arguments`, `schema`), printed by `migrate` and logged once at boot.

**Per-parent cap:** a `belongsToMany` include loads at most `configureOrm({ maxIncludedPerParent })` rows per parent (default 100). A cut is reported as `meta.truncated` on a list and the `Strutvane-Truncated-Includes` header on one record.

**Pivot tables:** a pure pivot table (two foreign keys, plus only `id`, timestamps and the tenant column) keeps its API, but gets `"pivot": true` and `sidebar.hidden: true`. The manifest leaves it out, so the admin UI shows no screen or sidebar entry for it. Writing a pivot row now needs the pivot's own policy **and** `update` on both parent rows (before and after a PATCH, the stored row for a DELETE); otherwise 403.

**New ORM APIs:** `Model.relationNames()`, `relation.describe()`, `configureOrm({ maxIncludedPerParent })`; `ResourceModel.present()` may return `{ truncated }`.

**Upgrading:**
- Run `node strut migrate` after upgrading, so `resources.json` carries the allow-list. Until then only relations already listed there that still match the model are includable (an app without `resources.json` has none).
- Write relation methods as one-line returns to make them includable.
- Pivot writes that relied on the pivot's policy alone now also need `update` on both parents.
- A resource with a model no longer lists foreign-key relations the model doesn't declare (they could never be included).
