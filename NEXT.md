# feat/rfc42-x1-exports: RFC-0042 X1, exports of existing helpers (framework 0.7.0)

Worktree `packages/_work/fw07-x1`, cut from `origin/main` c9af499. One **minor** changeset
(`.changeset/rfc42-x1-helper-exports.md`), not versioned. **Merge after framework 0.6.0 ships.**

## Done
- Root entry: `parseJsonSafely`, `JsonLimitError`, `type JsonLimitCode`, `type JsonLimits` (`src/security/safe-json.ts`);
  `ipBucket` next to `RateLimitStoreToken` (`src/http/app/throttle.ts`).
- `/database`: `relationSingular` (`src/database/orm/relation-methods.ts`).
- One HTML escaper: `src/support/html.ts`; `mail/template.ts` and `exceptions/debug-page.ts` re-export it,
  `http/docs-page.ts` wraps it (`String(value)` first). Output unchanged (RFC-0042 §12.1).
- TSDoc (why + example) on the three exports; `docs/package-authors.md` "Shared helpers (0.7)".
- Tests: `test/foundation/helper-exports.test.ts` (identity with the internal functions, refusals, fast-check
  properties for prototype safety, the IPv6 /64 bucket and the one escaper), `helper-exports.test-d.ts` (types,
  misuse fails to compile).

## Verified locally (Windows, `STRUTVANE_TEST_DOCKER=off`, capped lane)
- `tsc --noEmit`: clean; biome: clean.
- helper-exports, foundation/exports, security/safe-json, exceptions/*, http/docs-page, mail/template,
  security/security-types (+ type tests): 12 files, 128 tests; one test-case bug fixed, then helper-exports 11/11.

## Not in this PR (RFC-0042)
- §17 Q9 (do `issues`/`hint` of a registered add-on error reach the problem body?) is still to be answered with a
  test by a batch-1 PR.
- Add-ons delete their copies only after a parity test against their own corpus (webhooks, translations: JSON;
  form-builder: ipBucket; tags, translations: relationSingular), in their own releases after 0.7.0 is published.

## Next
1. GitHub CI (3 OS) is the full evidence (decision #151); re-run cancelled macOS / Windows 3221225477 jobs.
2. Merge after `release/0.6.0` ships; rebase on main first if NEXT.md or index.ts conflict.
