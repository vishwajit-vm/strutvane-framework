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

## Gate (local) and CI: BLOCKED, do not merge yet
- Local run 1 (loaded laptop): exit 1; 6269 passed, 2 failed, 1170 skipped of 7441; tsc no errors. Failures: make.test.ts
  "generated files type-check" (120 s timeout); abort-server.test.ts killQuery bound (16.9 s vs 15 s; re-run alone: passes).
- **GitHub CI on 4b1619f: security PASSES, but verify ubuntu node 24/26 and repeat FAIL.** The real MySQL test server never
  becomes ready: mysql2 3.27 refuses caching_sha2_password public-key retrieval over non-TLS by default ("Connect over TLS
  (ssl), provide serverPublicKey, or set allowPublicKeyRetrieval to true").
- Real behaviour change, not load: test/helpers/db-servers.ts:428 `mysql.createConnection(url)` and the production pool in
  src/database/db/mysql-driver.ts:505 pass none of these, so an app on MySQL 8 without TLS may also fail to connect.

## Next
- Decide (coordinator/lead): (a) tests: `allowPublicKeyRetrieval: true` for the local throw-away test servers only;
  (b) framework: expose `serverPublicKey` and an explicit opt-in `allowPublicKeyRetrieval` (env key, default off, risk
  documented); say in the changeset that non-TLS MySQL 8 needs TLS or one of them. Then re-run CI.
- Other repos whose origin/main lockfile resolves mysql2 3.24.6 (dev-only): charts, dashboards, queue-dashboard.
