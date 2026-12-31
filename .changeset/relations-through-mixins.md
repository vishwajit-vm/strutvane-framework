---
"@strutvane/framework": patch
---

`migrate` keeps the relations of a model wrapped in a mixin. A class written `class Product extends Searchable(Model('products', …), { … }) { category() { … } }` (as `@strutvane/search`'s README shows), or with nested or curried wrappers, lost every relation method in `.strutvane/resources.json`, so each `?include=` on it answered 422. The relation scan now finds the wrapped `Model(…)` call and reads the class's own methods, still without running app code; an `extends` clause with no `Model(…)` call, or more than one, attaches the methods to no table (fail closed). The parent-side relation `migrate` adds to a model file works on wrapped models too. (strutvane-search#14)
