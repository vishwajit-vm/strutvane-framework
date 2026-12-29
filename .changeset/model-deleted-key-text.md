---
"@strutvane/framework": minor
---

Model events are documented and tested as the seam add-ons use to clean up when a record is deleted (framework#91). The payload gets `keyText`: the primary key in canonical text form (integers in base 10 without leading zeros or sign, from a `number`, `bigint` or numeric string of up to 40 digits alike; UUIDs in lower case; other keys, and longer digit strings, unchanged). Add-ons that keep a record's key in a text column (media, tags, comments, activity entries) match on it, so each driver's spelling of a row is one key. The same rule is exported as `canonicalKeyText(value, kind)` from `@strutvane/framework/database`, for add-ons to store keys the same way. `key` is unchanged.

The guarantees add-ons rely on are now pinned on every engine: `delete()` (soft or hard) and `forceDelete()` announce one `<model>.deleted` each, with `soft`; a tenant row's event carries its tenant; nothing is announced before the commit, or at all for a rolled-back delete, including one in a rolled-back savepoint whose outer transaction commits. The v2 query builder has no mass delete, and pivot rows removed by `detach()` are not model deletes. Delivery stays in-process and at-most-once until the RFC-0006 outbox.
