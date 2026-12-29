# release/0.6.0: framework 0.6.0 (2026-12-29)

Worktree `packages/_work/fw060-release`, branch `release/0.6.0` cut from `origin/main` c9af499 (0.5.9, live on
npm `latest`). One integration branch, like `release/0.5.0`: each PR below is merged in with `git merge --no-ff`
(no rebase, no squash), so GitHub marks it merged when the release PR lands. Then `changeset version` → 0.6.0.

The per-branch notes are in git history: `git show <branch head>:NEXT.md` for each head below.

## Included (merge order)
| PR | branch @ head | what |
|---|---|---|
| #109 | `fix/scope-from-filter-85` @ e035a6f | list constraints compare text exactly on MySQL/MariaDB (#85) |
| #76 | `feat/extension-points-rfc29` @ 1cf7035 | RFC-0029 extension points (decision #153), incl. the 29 Dec review follow-ups |
| #81 | `feat/https-app-url-61` @ 9075479 | production refuses a non-https `APP_URL` (#61) |
| #105 | `feat/model-deleted-event-91` @ 29e2ff5 | `keyText` on model events, `canonicalKeyText` (#91); key:generate test fix |
| #100 | `fix/detect-mime-isobmff-90` @ e4e69b3 | `detectMime` reads ISO-BMFF brands (#90) |
| #111 | `feat/drizzle-kit-optional-55` @ f5332a0 | drizzle-kit as an optional peer (#55) |
| #108 | `docs/npm-link` @ a76e40d | README links to npm, changelog and docs |
| #89 | `chore/sync-tooling-1228` @ a42b08b | tooling sync (macOS CI on Node 24 only; action pins); equals tooling main's canonical files |

Not included: #110 (design catalogue; waits for a design-vivid release with a `strutvane` block), #84 and #86 (in
progress).

## Conflicts resolved
- `NEXT.md` (#81, #105, #100): replaced by this file.
- `scripts/smoke-dist.mjs` (#111 over #76): both checks kept, in order: the RFC-0029 §3.4 tenancy check, then the
  drizzle-kit-optional check (entries load and `list` runs without drizzle-kit; the v1 planner answers
  `drizzle_kit_missing`). No variable clashes.

## Version commit
- `npx changeset version`: 0.5.9 → **0.6.0**; six changesets consumed, all `minor`. #85's and #90's were `patch` and
  became `minor` because they change behaviour; #55's and #61's carry a BREAKING label.
- `strutvane.compat` `^0.5.0` → `^0.6.0` (a 0.x minor must move it; `test/console/compat.test.ts`).
- `package-lock.json` version refreshed (`npm install --package-lock-only`).
- `docs/upgrading.md` "0.5 → 0.6" lists all six changes, with what an app and an add-on do.

## Verify
- Local (lane c, `STRUTVANE_TEST_DOCKER=off`): biome, `tsc --noEmit` (root and `test/database/orm`), `tsdown` +
  `node scripts/smoke-dist.mjs`, the touched test files. Results: see the release PR.
- Full evidence: GitHub CI on the release PR (3 OS + repeat-3x, decision #151).

## After merge (RELEASE_ENABLED=true: the merge stages 0.6.0)
1. The lead approves the staged version on npmjs.com (2FA); check `npm view @strutvane/framework@0.6.0 gitHead` =
   the merge commit; GitHub Release `v0.6.0` from the CHANGELOG entry.
2. Add-ons widen `peerDependencies["@strutvane/framework"]` and `strutvane.compat` to `^0.5.8 || ^0.6.0` (list in
   `packages/_work/fw060-PLAN.md` §4); create-strutvane's skeleton moves to `^0.6.0` once auth/ui/designs accept it.
3. 0.6.x follow-up: normalise `APP_ENV` where the application resolves it (one rule for every check).
