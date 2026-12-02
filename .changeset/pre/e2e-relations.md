---
"@strutvane/framework": patch
---

Generated CRUD API works out of the box (issue #13, end-to-end run of 2026-12-01):

- `node strut migrate` and `sync` fill a new table's model while it is still the untouched stub `make:migration` wrote: `fillable` gets the migration's own columns, and each `foreignId('customer_id').constrained()` gets `customer() { return this.belongsTo(Customer, 'customer_id') }`. Keys, managed timestamps, soft deletes, the tenant column, secrets, hidden columns and privilege-like names (`is_*`, `*_at`, `*_by`, `role`, `plan`, `owner_id`, `user_id`) stay out and are listed in a comment. A foreign key whose parent table has no model gets no relation and stays out of `fillable`, so the app still boots. A model the developer changed is never rewritten.
- The boot check for writable foreign keys (`unresolved_reference`) no longer reports "has no relation" when the relation exists but can't be used. It now gives the real reason: the related model's own options are invalid (for example `is_active` in its `fillable` without `allowSensitive`, the case in the issue), or the relation points at another table (`reference_mismatch`).
