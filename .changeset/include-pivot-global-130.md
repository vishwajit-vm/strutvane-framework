---
"@strutvane/framework": patch
---

Fix (framework#130): in a teams app on PostgreSQL, `?include=` of a `belongsToMany` from a team table to a `{ global: true }` table (a team pivot such as `product_tag` pointing at shared `tags`) returned `[]`; `withCount` and `whereHas` from the shared side counted nothing. A query whose own table is shared ran without the active team, so the pivot's row-level security hid every link. Every ORM query now sets the active team when any table it touches is team-scoped (its own table, a join, a count or an `EXISTS` subquery). Tenancy is unchanged: the pivot rows are still filtered by the ORM's tenant condition and by RLS, and only the active team is ever sent, so RLS shows that team's links and nothing more.
