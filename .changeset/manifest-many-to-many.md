---
'@strutvane/framework': minor
---

Many-to-many relations are now described in the manifest, so the admin can show and edit a record's links, for example a product's tags (RFC-0011, acceptance H-02).

Until now a pure pivot table such as `product_tag` had an API but no screen, and nothing in `/.well-known/strutvane.json` told the admin it existed. Now each resource may carry an optional `relations` list. Every entry names a `belongsToMany` relation that `node strut migrate` allow-listed in `resources.json`: the related resource and its title field, plus the pivot's API path, its two keys, the largest page size the list APIs accept (`maxPerPage`) and what the signed-in user may do with links (`list`, `attach`, `detach`). `@strutvane/ui` uses it to list linked records and add or remove links through the pivot's own API, which still checks every request.

- **New contract types** in `@strutvane/framework/contracts`: `ResourceRelationDescriptor`, `PivotDescriptor`, `PivotCapabilities`, and the optional `ResourceDescriptor.relations`.
- **Per user, deny by default.** A relation is described only when the related resource is in that user's manifest, the pivot is served under the API base path, its two keys are different visible id fields pointing at the two tables' primary keys, and the user has at least one link capability. The capabilities mirror the API's own checks: the pivot's policy, `viewAny` and `update` on both linked resources, and a pivot row id to list and remove links by.
- **Checked last.** After everything else that shapes the manifest (including `manifest.build` hooks), a relation whose related resource is gone is dropped, and a title field that is no longer described falls back to `id`. Nothing is ever widened.
- **Each link is stored once.** Creating a link that already exists on a pure pivot, or moving one onto it, now answers 422 `validation_failed` with one `unique_combination` issue naming both keys, even without a unique index on them. Before, a pivot without that index stored the link twice; with the index the answer is unchanged. `t.unique(['product_id', 'tag_id'])` is still recommended, because it also settles two requests racing.
- **Additive.** `manifestVersion` stays `1`, a resource without such a relation has no `relations` member, and older clients ignore it.
