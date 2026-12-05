---
"@strutvane/framework": minor
---

Relations come from the model (RFC-0009, acceptance F-11).

**Includes and `resources.json`:**
- Include names and the relations in `.strutvane/resources.json` are now the model's own relation methods. `Order.items()` is `?include=items`; before, the name was derived from the child table and gave 422.
- Many-to-many works: `Product.tags()` (`belongsToMany`) is listed with `kind: "belongsToMany"` and its `pivot`, and `?include=tags` loads the related rows through the pivot under the related model's policy.
- A relation method is one whose whole body is `return this.belongsTo(…)`, `this.hasMany(…)` or `this.belongsToMany(…)`. It is read from source, never by running a method a request names.

**Pivot tables:** a pure pivot table (two foreign keys, plus only `id`, timestamps and the tenant column) keeps its API, but gets `"pivot": true` and `sidebar.hidden: true`. The manifest leaves it out, so the admin UI shows no screen or sidebar entry for it.

**New ORM APIs:** `Model.relationNames()` and `relation.describe()`.

**Upgrading:**
- Write relation methods as one-line returns to make them includable.
- A resource with a model no longer lists foreign-key relations the model doesn't declare (they could never be included).
