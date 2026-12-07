---
'@strutvane/framework': patch
---

The manifest describes many-to-many relations (RFC-0011, acceptance H-02).

Each resource in `/.well-known/strutvane.json` may now carry an optional `relations` array: for every `belongsToMany` relation that `resources.json` allow-lists on a pure pivot, the relation name, the related resource and its title field, and the pivot's API path, its two keys, the largest list page size (`maxPerPage`) and what this actor may do with links (`list`, `attach`, `detach`). `@strutvane/ui` can use it to show and edit a record's links (a product's tags) through the pivot's own API, which still enforces every rule.

- New public contract types in `@strutvane/framework/contracts`: `ResourceRelationDescriptor`, `PivotDescriptor`, `PivotCapabilities`, and the optional `ResourceDescriptor.relations`.
- Per actor and deny by default: a relation is described only when the related resource is in the actor's manifest, the pivot is served under the API base path, both keys are two different visible id fields pointing at the two tables' primary keys, and the actor has at least one link capability. The capabilities mirror the API's checks (the pivot policy, `viewAny` and `update` on both linked resources, a pivot row id for listing and removing links).
- `relations` are checked last, after the v1 runtime's `manifest.build` hooks too: a relation whose target is gone is dropped, and a title field the target no longer describes falls back to `id`.
- A pure pivot stores each link once: creating a link that already exists, or moving one onto it, answers 422 `validation_failed` with a `unique` issue on each key even without a unique index on both keys (the answer the index already gave).
- Additive: `manifestVersion` stays `1`, resources without such a relation have no `relations` member, and older clients ignore it. A patch, not a minor, so every add-on's `^0.4.0` framework peer range still accepts it (RFC-0011, Compatibility).
