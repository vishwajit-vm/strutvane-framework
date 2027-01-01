---
'@strutvane/framework': patch
---

A writable foreign key is satisfied by a `belongsTo` on that column whatever the method is called (#136). `author() { return this.belongsTo(User, 'user_id') }` used to make `migrate` warn that the API would not boot, and the boot then did stop with `unresolved_reference`, because both only looked for a method named like the column (`user()`). Both now use one rule: the method named like the column if there is one, else the only `belongsTo` whose key is the column. `migrate` reads the relations from the model file's syntax tree, so a comment mentioning `user(` no longer silences the warning, and a `hasMany` or a `belongsTo` on another key doesn't count. Two `belongsTo` on one key, neither named like it, are reported as ambiguous by both.
