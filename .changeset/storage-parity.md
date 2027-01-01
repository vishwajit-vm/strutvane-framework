---
'@strutvane/framework': minor
---

Storage parity with Laravel (RFC-0048) and storage drivers from packages (#204).

- Every disk is a `Filesystem`: `copy`, `move`, `copyTo`/`moveTo` (streaming, refused between tenants), `prepend`/`append`, `json`, `missing`, `deleteMany`, `files`/`allFiles`/`directories`/`allDirectories`, `makeDirectory`/`deleteDirectory`, `get`/`setVisibility`, `path` (local), `download`/`response` with safe headers, and `temporaryUrl` options `contentType`/`contentDisposition` (signed). New `StorageDisk` members are optional; the framework falls back to the basic methods, and uses an add-on's native `copy`/`move` (`CopyingDisk`) when present.
- `scoped`, `read-through` and `readOnly` disks in `config/filesystems.ts` (and `scopedDisk`, `readThroughDisk`, `readOnlyDisk`); `Storage.build()`; local `permissions`; `buildTemporaryUrlsUsing()`.
- `StorageDriverRegistryToken`: packages register drivers (`s3`, `azure-blob`, `gcs`…) that `config/filesystems.ts` and `FILESYSTEM_DISK` can use. An unregistered driver still stops boot, naming `node strut add storage`.
- `Storage.fake()` / `Storage.persistentFake()` with `assertExists`, `assertMissing`, `assertCount`, `assertDirectoryEmpty`, `assertEmpty`.
- `node strut storage:unlink`.
- New error codes `storage_read_only`, `storage_cross_tenant`, `storage_operation_unsupported`.
