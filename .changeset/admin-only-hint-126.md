---
"@strutvane/framework": patch
---

Fix (framework#126): in a teams app, a generated resource without a policy file served admins only (the deliberate deny-by-default), but team owners and members got a bare 403 and nothing said which step was missing. Two changes, and the decision itself is unchanged:

- `node strut migrate` now prints one note after registering new resources, in an app with `config/auth.ts` that hasn't set `generatedResources: 'role-map'`. The note names the resources only admins can use, says that team owners and members (or other signed-in users) get 403, and gives the two fixes: a policy (`node strut make:policy <Model>`) or the role-map opt-in.
- The first time the admins-only default refuses a signed-in non-admin on a resource, the app logs (`info`) which resource refused, why, and the same two fixes. It logs this once per resource per app. The client still gets only the standard 403 `forbidden`.
