# release/0.7.0: framework 0.7.0 (2027-01-01)

Worktree `packages/_work/fw070-release`, branch `release/0.7.0` cut from `origin/release/0.6.1` 9ce96fe (the 0.6.1
release PR #175, not merged yet when this branch was cut). One integration branch, like `release/0.6.0` and
`release/0.6.1`: each PR below is merged in with `git merge --no-ff` (no rebase, no squash), so GitHub marks it
merged when the release PR lands. Then `changeset version` → 0.7.0.

**Merge order:** framework 0.6.1 (#175) live first, and hub#108 (RFC-0042, decision #174) merged. If #175 lands
with changes after 9ce96fe, merge `origin/main` into this branch before merging the release PR.

The per-branch notes are in git history: `git show <branch head>:NEXT.md`.

## Included (merge order)
| PR | branch @ head | what |
|---|---|---|
| #157 | `feat/export-resource-type` @ d8cd124 | `resourceTypeOf(table)` from `/core`; one derivation for catalog, role maps and controller |
| #171 | `fix/0.6.1-gap-170` @ 5510452 | `ResourceDescription.global` for `{ global: true }` tables (#170) |
| #121 | `feat/rfc42-x1-exports` @ 3d17ca9 | RFC-0042 X1: `parseJsonSafely`, `ipBucket`, `relationSingular`; one HTML escaper |
| #122 | `feat/rfc42-k1-secret-helpers` @ 021d2c2 | RFC-0042 K1: `compareSecret`, `replaceEnvSecret`, `decryptStringWithKeyInfo` |
| #120 | `feat/rfc42-o1-query-timing` @ 6c4cd1f | RFC-0042 O1: `QueryEvent.startedAt` and `connection` |
| #123 | `feat/rfc42-e2-orm-clock` @ bdbf0b5 | RFC-0042 E2: ORM timestamps from `ClockToken` |
| #147 | `feat/rfc42-n1-vetted-fetch-v2` @ 1b1067d | RFC-0042 N1: the vetted fetch for user-supplied URLs |

## Not included
- #167 (`installTenancy` devkit helper, #151): written before 0.6.0, whose RFC-0029 work already added a devkit
  tenancy reader (`readAppTenancy`, `tenancyFromSources`, never guesses "off"). #167 adds a second reader with the
  same export names and laxer rules (a computed `enabled` counts as off), so it conflicts at the export level. It
  needs a rework: `installTenancy(ctx)` on top of 0.6.0's `readAppTenancy`. See the review on #167.
- #150 (RFC-0042 W1, `Builder.update()` / `lockForUpdate()`): its CI is red (formatting in a type-test file), so
  no real-server run exists yet, and the security review asked for in STATE has open items (recorded privately).
  Stays for a later 0.7.x/0.8 train.

## Conflicts resolved
- `NEXT.md` (in #121, #122, #120, #123, #147): replaced by this release NEXT.md.
- `src/core/index.ts` (#122 next to #157): both exports kept.
- `src/foundation/application.ts` (#123 on 0.6.1's #119): kernel boot keeps #119's
  `registerGlobalFrameworkTables(queue tables)` after `configureTenancy`, then #123's `configureOrm({ clock })`.
- `docs/orm.md` (#123 on 0.6.0): 0.6.0's "Models for a package's own tables" stays; #123's section follows.
- `src/security/http-client.ts`, `src/security/http.ts` (#147 on 0.6.1's #156): #156's shared `boundedOption()`
  and `MAX_*` limits kept everywhere; #147's `systemResolver`, ports, resolver option and `resolverOption()` kept;
  #147's local `bounded()` dropped. #147's new `checkFetchTarget()` checks `timeoutMs` with `boundedOption()` too.
- `docs/package-authors.md` (#147 on #121): both 0.7 bullets kept.
- Integration fix (no conflict marker): #147's `src/security/http-config.ts` kept its own copies of the timeout and
  size limits; it now imports #156's `MAX_TIMEOUT_MS` / `MAX_RESPONSE_BYTES` (same values, one source).

## Version commit
- `npx changeset version`: 0.6.1 → **0.7.0**; seven changesets consumed, all `minor`.
- `strutvane.compat` `^0.6.0` → `^0.7.0` (a 0.x minor moves its own compat; `test/console/compat.test.ts`).
- `package-lock.json` version refreshed.
- `docs/upgrading.md` "0.6 → 0.7": every change with what an app and an add-on each do.

## Verify
- Local (lane c, `STRUTVANE_TEST_DOCKER=off`): biome, `tsc --noEmit` (root and `test/database/orm`), the touched
  test files plus neighbours with `--maxWorkers=2`. Results: see the release PR.
- Full evidence: GitHub CI on the release PR (decision #175).

## After merge
1. Approve the staged 0.7.0 on npmjs.com.
2. `npm view @strutvane/framework@0.7.0 gitHead` equals the merge commit.
3. GitHub Release `v0.7.0` from the CHANGELOG entry.
4. Add-ons widen their framework peer range and `strutvane.compat` to include `^0.7.0`.
