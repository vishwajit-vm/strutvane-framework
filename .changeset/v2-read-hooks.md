---
"@strutvane/framework": patch
---

v2: `ResourceController` runs `resource.beforeQuery` and `resource.serialize` like the v1 resource routes (hub integration map §4), so a package's read handlers (`@strutvane/auth`'s `auth.fieldRead`) apply on v2 apps too.

- `resource.beforeQuery` receives `{ resource, action, actor, filter }`, with `filter` the policy's list scope (`viewScope`) as a `QueryFilter`. The filter a handler returns is ANDed with the policy's scope (never wider) for `index` (in the SQL and on every row), each `?include=`, the bound record of show/update/delete/restore (outside it: 404), written foreign keys (422 `not_found`), pivot parents (403), and the row after store/update (403, rolled back). It is translated to list conditions by the same rules as the role-map policy (now in `filter-scope.ts`), narrowing what it can't say exactly.
- `resource.serialize` receives `{ resource, type, actor, record }` for every record a response returns (`index`, show, store, update, restore), with included relations serialised row by row under the related resource's name and put back.
- Both fail closed: a handler's error fails the request, and a result that isn't a filter or a record is a 500. With no handler registered nothing extra runs.
