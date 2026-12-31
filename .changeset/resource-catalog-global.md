---
"@strutvane/framework": minor
---

`ResourceCatalog`: a table created (or marked) `{ global: true }` is now described with `global: true` (`ResourceDescription.global`, `@strutvane/framework/contracts`), so a `PermissionProvider` can tell data shared with every team (categories, countries) from a table that only lacks a tenant column. The mark is set only when no tenant column is described, and never on any other table: a provider that ignores it sees exactly what it saw before. `@strutvane/auth`'s role map uses it to let a team role's read wildcards (`viewAny`, `view`) reach shared tables (framework#170, strutvane-auth#51). Additive RFC-0027 amendment.
