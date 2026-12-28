---
"@strutvane/framework": patch
---

The v2 `Application` now runs the `manifest.build` and `resource.beforeWrite` hooks (#44). Until now only the v1 runtime ran them, so on a v2 app a package's handlers silently did nothing: `@strutvane/auth`'s field-level write rules (`auth.fieldWrite`) refused nothing, and its manifest handler (`auth.fieldManifest`) never hid unreadable fields from the admin manifest.

- `ResourceController.store()` and `update()` run the `resource.beforeWrite` handlers after the policy and validation, and before reference checks, `prepareForStore` / `prepareForUpdate` and any write, with the documented payload `{ resource, type, action, actor, tenantId, input }` (`input` is a frozen copy of the validated fields the client sent). A handler that throws a Strutvane error refuses the write with that problem (auth's `ForbiddenError` is a 403), any other error is a 500, no later handler runs, and nothing is stored.
- `GET /.well-known/strutvane.json` runs the `manifest.build` handlers with `{ actor, manifest }` in registration order, then the many-to-many relation pass (RFC-0011), so a handler can still never widen `relations`. A failing handler, or one that returns a payload without a manifest, fails the request instead of serving an unadapted manifest.

The v2 controller still does not run `resource.beforeQuery` or `resource.serialize`; keep read rules in the policy (`viewScope`, `readableFields`).
