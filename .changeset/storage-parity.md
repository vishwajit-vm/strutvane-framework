---
'@strutvane/framework': minor
---

Storage parity with Laravel (RFC-0048) and storage drivers from packages (#204).

- Every disk is a `Filesystem`: `copy`, `move`, `copyTo`/`moveTo` (streaming, refused between tenants), `prepend`/`append`, `json`, `missing`, `deleteMany`, `files`/`allFiles`/`directories`/`allDirectories`, `makeDirectory`/`deleteDirectory`, `get`/`setVisibility`, `path` (local), `download`/`response` with safe headers, and `temporaryUrl` options `contentType`/`contentDisposition` (signed). New `StorageDisk` members are optional; the framework falls back to the basic methods, and uses an add-on's native `copy`/`move` (`CopyingDisk`) when present.
- `scoped`, `read-through` and `readOnly` disks in `config/filesystems.ts` (and `scopedDisk`, `readThroughDisk`, `readOnlyDisk`); `Storage.build()`; `buildTemporaryUrlsUsing()`.
- Local disks set Laravel's file modes by default: private files `0o600` and folders `0o700`, public files `0o644` and folders `0o755`; `permissions` in `config/filesystems.ts` changes any of them. **Upgrade note:** if another OS account reads the storage folder (a backup agent, a second service), give it a group and set `permissions: { file: { private: 0o640 }, dir: { private: 0o750 } }`; files already on disk keep their modes until they are written again.
- `StorageDriverRegistryToken`: packages register drivers (`s3`, `azure-blob`, `gcs`…) that `config/filesystems.ts` and `FILESYSTEM_DISK` can use. An unregistered driver still stops boot, naming `node strut add storage`.
- `Storage.fake()` / `Storage.persistentFake()` with `assertExists`, `assertMissing`, `assertCount`, `assertDirectoryEmpty`, `assertEmpty`.
- `node strut storage:unlink`.
- New error codes `storage_read_only`, `storage_cross_tenant`, `storage_operation_unsupported`.
