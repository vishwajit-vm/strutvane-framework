# feat/rfc42-k1-secret-helpers: RFC-0042 K1, secret helpers (framework 0.7.0)

Worktree `packages/_work/fw07-k1`, cut from `origin/main` c9af499. One **minor** changeset
(`.changeset/rfc42-k1-secret-helpers.md`), not versioned. **Merge after framework 0.6.0 ships.**

## Done
- `/core` `compareSecret(presented, expected)` (`src/core/secret.ts`): SHA-256 of both, `timingSafeEqual`;
  `false` for non-strings, an empty expected value and ill-formed strings (lone surrogates map to one UTF-8
  replacement character, so hashing alone would call two different strings equal).
- `/devkit` `replaceEnvSecret(root, key, { bytes, create })` (`src/devkit/env-secret.ts`): key regex, bytes 16–128,
  reads through `support/safe-file.ts`, refuses a symbolic link / non-regular / hard-linked `.env`
  (`unsafe_env_path`) and a missing one unless `create: true` (`file_not_found`), refuses a multi-line current value
  (`invalid_env_value`), writes a temp file (O_EXCL, old mode or 0600) and renames, one retry on
  EPERM/EBUSY/EACCES, then `env_write_failed`. Keeps every other byte (CRLF, BOM, comments, `export`).
- `Encrypter.decryptStringWithKeyInfo()` → `{ value, stale }`; `decryptString` shares the private `#open`.
- New devkit codes `unsafe_env_path`, `env_write_failed` (DEVKIT_EXIT + CLI catalog messages with hints).
- Docs: `docs/package-authors.md` (Secrets), `docs/security.md`, `docs/absorbed/devkit.md`.
- Tests: `test/core/secret.test.ts` (incl. timing property: always two 32-byte digests), `test/devkit/env-secret.test.ts`
  (symlink, dangling symlink, directory, hard link, missing file ± create, mode on POSIX, crash before rename, EPERM
  retry, secret never in messages, text-edit property), `test/security/encrypter-key-info.test.ts`,
  `test/core/secret-helpers.test-d.ts`; devkit export list updated.

## Robustness pass (2026-12-30, after review)
- Temporary file is `.env.<12 hex>.tmp` (covered by the skeleton's `.env*` ignore rule); a temp file that can't be removed after a failure is named in a `STRUTVANE_ENV_TEMP_LEFT` process warning (seams `remove`, `warn`).
- `handle.sync()` before the rename; the folder is flushed after it on POSIX (best effort).
- Owner and group kept on POSIX (`keepOwner`: chown when root, refuse with `unsafe_env_path` when it can't); Windows ACL behaviour documented.
- Strict UTF-8 decode (`TextDecoder` fatal, BOM kept), else `invalid_env_value`; lines inside another key's quoted multi-line value are skipped with `parseEnv`'s rule, and the result is re-parsed with `parseEnv` (only the key may change, else `invalid_env_value`).
- Tests: `test/devkit/env-secret.test.ts` (temp name vs ignore globs, warning, sync order, owner kept / keepOwner unit cases, multi-line values of other keys, escaped quote, lone-CR guard, invalid UTF-8, parseEnv property).

## Deviations from the RFC text (for review)
- One extra error code, `env_write_failed`, for "a clear error naming the file" after the retry (RFC §9.3).
- A hard-linked `.env` is refused (a rename would leave the old secret under the other name).
- The framework's own CSRF / maintenance comparisons were **not** moved to `compareSecret` ("may", RFC §9.2): they
  compare equal-length HMACs and keep `timingSafeEqual`.

## Verified locally (Windows, `STRUTVANE_TEST_DOCKER=off`, capped lane)
- `tsc --noEmit` clean, biome clean.
- secret, env-secret, encrypter-key-info, crypto, env-editor, devkit index, console/framework: first run 3 test bugs
  (fixed); re-run of the fixed files 98 passed / 3 skipped (symlink cases skip on Windows without the privilege).

## Next
1. GitHub CI (3 OS) is the full evidence (decision #151); Linux/macOS run the symlink cases.
2. Follow-ups after 0.7.0 is published: observability deletes its comparison after a parity test; inspector and
   log-viewer use `compareSecret` + `replaceEnvSecret` for `*:token`; webhooks re-seals lazily and drops
   `webhooks:reseal`.
