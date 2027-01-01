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

## Next
- Tests for every new behaviour (memory + local, property tests, attack tests, type tests), docs/storage.md,
  changeset (minor), gate, security review, PR (Closes #204).
