# fix/mysql2-3.27: mysql2 floor >=3.27.0 (GHSA-f763-mv98-7rv9), 2026-12-23

Worktree `packages/_work/fw-mysql2`, from `origin/main` d4cbe72. PR framework#69, not merged (the coordinator merges;
`changeset version` not run). (The 0.5.8 notes are in git history: `git show d4cbe72:NEXT.md`.)

## Done
- `peerDependencies.mysql2` `>=3.24.6` -> `>=3.27.0` (still optional); `devDependencies.mysql2` 3.24.6 -> 3.27.0;
  lockfile re-resolved, registry.npmjs.org only.
- `test/database/driver-floors.test.ts` (3 tests, pass): the peer floor and the devDependency stay >= 3.27.0.
- Patch changeset `.changeset/mysql2-ghsa-f763.md`.
- Audit: before (origin/main lockfile) `npm audit --omit=dev --audit-level=high` exit 1 (mysql2 high; 1 low, 4 moderate,
  1 high); after exit 0 (1 low, 4 moderate); plain `npm audit --audit-level=high` exit 0. CI runs the `--omit=dev` form.
- Own SQL: the framework pins `NO_BACKSLASH_ESCAPES` on every MySQL/MariaDB session (`sessionSettings`), i.e. the
  affected mode, but its own parameterised SQL uses `execute()` (prepared, not affected); `query()` is used only without
  values; DDL writes backslash-bearing values as hex literals. Apps calling `query(sql, values)` on old mysql2 were exposed.
- Advisory note: the GitHub advisory lists the first patched version as 3.25.0; 3.27.0 (2026-12-15) was chosen as floor.

## Gate (local)
- Run 1 started ~03:00 IST on a heavily loaded laptop; result: see the PR comment / coordinator report (it had not
  finished at the time of this commit). Runs 2-3 not started (stop protocol at 03:30).
- Evidence to rely on: GitHub CI on framework#69 (verify x3 OS, repeat, security).

## Next
- Check framework#69 CI (the `security (audit, secrets)` job should now pass); the coordinator merges, which stages 0.5.9.
- Other repos whose `origin/main` lockfile resolves mysql2 3.24.6: charts, dashboards, queue-dashboard (and auth, fixed in auth#42).
