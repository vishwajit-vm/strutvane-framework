---
"@strutvane/framework": minor
---

`generatedResources` moves to `config/api.ts`, and the `node strut permissions` report takes role names from the permission provider (RFC-0027 §10 Q2, framework#84).

Framework 0.5.6 read two things from the app's `config/auth.ts`, a file the auth package owns: the `generatedResources` setting at boot and the role names for `node strut permissions`. That read is not one of the six connections of the integration map (D23), so 0.6 moves both:

- **`generatedResources` is read from `config/api.ts`** (`api` in the config tree, else the file itself, plain data or `defineConfig`). The default stays `'admin-only'`, and any other value than `'admin-only'` or `'role-map'` still stops the boot with `invalid_generated_resources`, now naming the file it came from.
- **The old key still works in 0.6**, with one warning per boot naming `config/api.ts`. **0.7 stops reading it.** When both files set it, they must say the same; otherwise boot stops with `invalid_generated_resources` naming both values, so the framework and the permission package can never act on two different answers.
- **New `GeneratedResourcesToken` and `GeneratedResourcesAccess` in `@strutvane/framework/core`:** the setting as the framework resolved it, bound at boot, so a permission package (`@strutvane/auth`) can learn it through a container token instead of reading the framework's config file. Unbound (the v1 runtime) means `'admin-only'`.
- **New optional `PermissionProvider.roleNames()` in `@strutvane/framework/contracts`:** the role names the provider knows, used only by the `node strut permissions` report (never for decisions). Admin roles, duplicates and anything that isn't a non-empty string are left out. A provider without it still gets the names from `config/auth.ts` `roles` in 0.6; 0.7 stops.
- The generated `routes/resources.gen.ts` header, `make:policy` stubs and `node strut models` / `permissions` texts now name `config/api.ts`.

**Migration (only for apps that set `generatedResources`):**

1. Add the key to `config/api.ts` and list the file in `config/index.ts`:

   ```ts
   // config/api.ts
   export default { generatedResources: 'role-map' }
   ```

2. Keep `generatedResources` in `config/auth.ts` too, with the same value, until your `@strutvane/auth` release reads `GeneratedResourcesToken` (its role map needs the opt-in to wire the resource catalog). The framework warns once per boot while the old key is there; remove it after updating auth, and before framework 0.7.

Apps that never set `generatedResources` change nothing.
