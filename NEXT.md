# feat/storage-parity: RFC-0048 storage parity + framework#204 storage drivers (2027-01-01)

Worktree `packages/_work/fw-storage-parity`, branch `feat/storage-parity` cut from `origin/main` 37e1c00.
RFC: hub `rfc/storage-parity` (hub#137, draft), `docs/rfcs/0048-storage-parity.md`.

## Done (in code)
- Contract (`src/contracts/storage.ts`): `TemporaryUrlOptions`, `DirectoryOptions`, optional natives
  (`readOnly`, `copy`, `move`, `deleteMany`, `setVisibility`, `directories`, `makeDirectory`,
  `deleteDirectory`, `path`). `copy`/`move` match `@strutvane/storage`'s `CopyingDisk` exactly.
- `Filesystem` view (`filesystem.ts` Proxy + `operations.ts` fallbacks); local/memory natives;
  `file-response.ts` (download/response), `disposition.ts`, signed response overrides (signing + serve-signed).
- Wrappers: `scoped-disk.ts` (tenant disk now built on it + `scope.ts` tenant mark), `read-only-disk.ts`,
  `read-through-disk.ts`. Fakes: `fake.ts`. Facade: `facades/storage.ts`.
- `storage-config.ts`: drivers `scoped`, `read-through`, package drivers via `StorageDriverRegistryToken`
  (`drivers.ts`, framework#204), `readOnly`, `permissions`, `Storage.build()` builder.
- Manager: `set`, `build`, derived disks resolved lazily (cycle-checked), views.
- `storage:unlink` command. Error codes in `storage/catalog.ts` (registered with FRAMEWORK_ERRORS).

- Tests: `test/storage/parity/` (operations on memory, local and a no-natives disk; responses and signed
  overrides with fuzzing; local natives, links and permissions; wrappers with prefix property tests and
  tenant/read-only attacks; config, drivers, build, set; fakes and facade; type tests) and
  `test/commands/storage-unlink.test.ts`. docs/storage.md, docs/http.md, changeset (minor).
- Security review (pass 1): every finding fixed with regression tests (view-level key/readOnly checks,
  same-location copy/move no-op, read-only read-through never promotes, proxy freeze traps, opaque
  scoped cursors, local modes before rename, link containment for destructive local operations,
  build() root confinement, driver error redaction).

- PR #206 opened (Closes #204). RFC-0048 accepted (decision #178, hub#137): Q1 local permissions on by
  default (Laravel's 0644/0600, 0755/0700; `DEFAULT_LOCAL_PERMISSIONS`), Q2 deleteMany, Q3 501, Q4
  read-through deletes both. origin/main (#202 add-on rename, #205) merged in; then origin/main b853ae3
  (#207, RFC-0046 part 2 related queries) merged in, conflicts kept both sides (messages.ts: #207's
  `include_too_large` and the storage catalog; this file keeps this branch's notes).

## Next
- PR CI green, then the coordinator merges (not this branch's agent).
