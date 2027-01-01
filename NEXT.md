# release/0.6.1: framework 0.6.1 (2027-01-01)

Worktree `packages/_work/fw061-release`, branch `release/0.6.1` cut from `origin/main` f4aee15 (0.6.0, live on
npm `latest`). One integration branch, like `release/0.6.0`: each PR below is merged in with `git merge --no-ff`
(no rebase, no squash), so GitHub marks it merged when the release PR lands. Then `changeset version` → 0.6.1.

Only patch-level PRs (each one's `.changeset/*.md` is `patch`, or it has none). The per-branch notes are in git
history: `git show <branch head>:NEXT.md`.

## Included (merge order)
| PR | branch @ head | what |
|---|---|---|
| #118 | `fix/refuse-azure-host-agent` @ aa5b204 | tests only: the host-agent address through HttpClient and embedded DNS answers |
| #117 | `fix/multipart-request-order` @ 85ac3f2 | multipart uploads keep the files' request order |
| #155 | `fix/dev-url-origin-127` @ 5cb307b | `node strut dev` names APP_URL when it is the same loopback server (#127) |
| #148 | `fix/include-pivot-global-130` @ 37f66ad | include from a team pivot to a global table returns its rows (#130) |
| #149 | `fix/search-uuid-in-filter` @ fcce84a | search uuid columns on PostgreSQL; `in` filter takes a comma list (A-03, A-11) |
| #146 | `fix/dry-run-guard` @ 2436584 | `--dry-run` never runs a command for real (A-02) |
| #152 | `fix/cli-manifest-log-acceptance` @ 2381f75 | CLI list, message placeholders, manifest restore, log file paths (A-12, A-13, A-16, A-17) |
| #156 | `fix/http-client-hardening` @ 0747f60 | outgoing request hardening in safeFetch and HttpClient |
| #168 | `fix/0.6.1-129` @ 63b92df | migrate names a table without a model and stops reporting it as served (#129) |
| #169 | `fix/0.6.1-126` @ 85ad431 | say why a generated resource refuses team owners, and how to open it (#126) |
| #172 | `fix/0.6.1-gap-relscan` @ 59304e4 | keep the relations of a model wrapped in a mixin (search#14) |
| #173 | `fix/0.6.1-gap-qtimeout` @ cdc42ef | warn at boot about a job timeout retryAfter can't hold (media-library#14) |
| #119 | `fix/queue-tables-global` @ 3e9492a | the queue's tables are global framework tables under tenancy |
| #110 | `feat/design-catalogue-83` @ 1b2a7b5 | `design:use` derives its designs from the catalogue, still fail closed (#83) |
| #174 | `docs/readiness-evidence` @ 0c73914 | docs: R1–R9 evidence for 0.5.9 and 0.6.0 |

Not included (0.7.0, `minor` changesets, new public API): #157 (`resourceTypeOf` export), #167 (`installTenancy`
devkit helper), #171 (`ResourceDescription.global`).

## Conflicts resolved
- `src/runtime/schema-commands.ts` (#119 over 0.6.0's RFC-0029): `prepareOrm` keeps `configureTenancyFromFiles`.
  The tenant column for the queue's global tables comes from the new internal `tenancyColumnFromFiles`
  (`src/foundation/database.ts`, not exported from the package), which reads the same sources in the same order as
  the booted app (config tree `tenancy` key, else `config/tenancy.ts`) without configuring the ORM. #119's own
  `config/tenancy.ts`-only reader is dropped, so a `tenancy` key in `config/index.ts` is honoured there too.
- `test/foundation/database.test.ts` (#119 over 0.6.0): both describe blocks kept, imports unioned.
- `src/console/commands/design.ts` (#110 over #146): #146's `supportsDryRun: true` with #110's description. #110's
  `run` checks `ctx.globals.dryRun` before installing or writing.

## Version commit
- `npx changeset version`: 0.6.0 → **0.6.1**; thirteen changesets consumed, all `patch`.
- `strutvane.compat` stays `^0.6.0` (a patch doesn't move it).
- `package-lock.json` version refreshed.

## Verify
- Local (lane c, `STRUTVANE_TEST_DOCKER=off`): biome, `tsc --noEmit` (root and `test/database/orm`), the touched test
  files plus neighbours with `--maxWorkers=2`. Results: see the release PR.
- Full evidence: GitHub CI on the release PR (decision #175).
