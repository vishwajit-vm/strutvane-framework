# fix/e2e-relations: the last end-to-end blockers (issue #13), 0.2.0-next.6

Branch `fix/e2e-relations` from `origin/main` 8feaabe (= 0.2.0-next.5, PR #12 merged), worktree
`C:\personal_projects\strutvane\packages\_work\fw-e2e`. Repro app (everything from npm):
`packages/_work/_e2e/shop` (not edited); verified on a copy, `packages/_work/_e2e/shop-copy`.
Version bumped to **0.2.0-next.6** (`npx changeset version`; changeset `.changeset/pre/e2e-relations.md`).
Pushed, not merged, no PR (the coordinator merges after verifying the gate 3x).

## Root cause of the boot error
`referenceOf()` (`src/database/orm/resource.ts`, the `catch` around
`model.relation(...).relatedModel()`) swallowed **every** `OrmUsageError` into `undefined`.
In the shop app, resolving `Order.customer()` validates `Customer`'s options, and `Customer`
listed `is_active` in `fillable` without `allowSensitive` (`sensitive_fillable`, a privilege-like
name). That error became "Order has no relation that says which model that is" in
`checkResourceAccess()` (`src/http/app/resource-controller.ts`). The schema snapshot was loaded
and the relation was found; it was not a load-order problem and not PR #12.
Found with a throwaway script in the app (deleted afterwards): `Order.relation('customer')`
threw `OrmUsageError: Customer lists "is_active" as fillable ...`.

## Done
- `referenceOf()` returns `undefined` only for `unknown_relation`; other errors propagate, and a
  relation pointing at another table throws `reference_mismatch`.
- `checkResourceAccess()` wraps such an error in `BootError('unresolved_reference')` whose message
  names the relation and carries the ORM's reason (and `cause`).
- New `src/runtime/model-generation.ts`: `migrate` and `sync` fill a new table's model while it is
  byte for byte the `make:migration` stub (CRLF tolerated and kept): `fillable` = migration columns
  minus keys, managed timestamps, tenant column, secrets, hidden, privilege-like names; one
  `belongsTo` per constrained `*_id` foreign key, named like the column, importing the parent
  model (named export, single model per table). No parent model / name clash / no `_id` suffix:
  no relation and the key stays out of `fillable`. Left-out columns are listed in a comment.
  `pristineModelStub()` duplicates `modelStub()` (console may not import runtime and vice versa);
  a test pins them equal.
- README bullets; doc comments in `schema-commands.ts`, `migration-stubs.ts`, `resource-controller.ts`.

## Tests
- `test/runtime/generated-models.test.ts`: the shop app's exact migrations and models, real
  `migrate`, generated `routes/resources.gen.ts`, real boot and requests on SQLite. The first test
  fails on next.5 (checked by reverting the two src files: message was "has no relation").
  Also: wrong-table relation message, fixed model boots, migrate fills stubs once (sync too, never
  an edited model), resources.json agrees, filled models serve include / 409 / 422s.
- `test/runtime/model-generation.test.ts`: fillable rules, relations (self reference, two keys to
  one parent, user_id relation without fillable, clashes, default export, two models on a table),
  CRLF, idempotence, stubs left when nothing to fill, internal tables.

## App verification (shop-copy, tarball of this branch, port 3012)
- Edited models as in the issue: boot stops with the real reason (`Customer lists "is_active" as
  fillable ... allowSensitive`).
- Models reset to the stubs, `node strut sync`: both filled (Customer `['name', 'email']`,
  is_active left out; Order 4 columns + `customer()`).
- Admin sign-in 200; POST customer 201; POST order 201; `?include=customer` 200 with the customer;
  `is_active` 422 `unknown_field`; duplicate email 422 `unique`; `total: 123456789.00` 422
  `too_big`; unknown `customer_id` 422 `not_found`; DELETE referenced customer 409
  `record_in_use`; after deleting the order, DELETE customer 204.

## Gate
`npm ci`, then `STRUTVANE_TEST_DOCKER=require npm run ci` (logs `packages/_work/_test-logs/fw-e2e-gate-{1..4}.log`), *agent-reported*:
- run 1: 4,445 passed, 1 failed: `test/logging/midnight.test.ts` "timed out in 60000ms" while its
  wall time was 4,949 s; the laptop slept during the run (load/environment, not this change).
- runs 2, 3, 4 (keep-awake on): 242 files, 4,446 passed, 18 skipped, lint + typecheck + coverage +
  build + dist smoke green, 3 in a row (232 s, 224 s, 233 s).

## Follow-ups (not done here)
- Boot does not validate each resource model's own options (`Model.settings()`); a misconfigured
  model with no foreign key pointing at it fails on first use (500), not at boot.
- The 409 detail reads "This customers is still referenced" (table name, not the singular label).
- `release/0.3` may also want 0.2.0-next.6: the coordinator picks the order.
