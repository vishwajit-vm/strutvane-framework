# Storage

> Part of the [`@strutvane/framework` reference](../README.md#documentation). Upload limits and signed links are in [security.md](security.md#security-notes). On the docs site: [File storage](https://strutvane-docs.vercel.app/docs/latest/storage/).

`config/filesystems.ts` is read at boot: its disks (`local`, `memory`, `scoped` and `read-through` built in; cloud drivers such as `s3`, `azure-blob` and `gcs` come from `@strutvane/storage` through the storage driver registry, below) and its `default` disk (`FILESYSTEM_DISK` in the skeleton, which may name a package driver's disk). Without the file there is one private `local` disk at `storage/app/private`. Local disks may not share a folder or nest (boot fails with `invalid_filesystems_config`), and each keeps its metadata beside its root (`storage/app/.strutvane-disks/`), so a web server serving `storage/app/public` never sees it. A bad disk (a driver nobody registered, a `default` that names no disk, bad `permissions`, a scoped prefix with `..`, disks built on each other in a circle) stops the boot with `invalid_filesystems_config`; an unknown driver's message names `node strut add storage`. `Storage.put()` / `Storage.disk('public')` work in requests, commands and `app.run()`.

Every disk with `visibility: 'public'` is **served by the app** under the path of its `url` (the skeleton's `public` disk: `APP_URL/storage`, so `GET /storage/avatars/7.png`); without a `url`, `public` is served at `/storage` and others at `/storage/<name>`. Only `GET`/`HEAD`, only files stored as public, keys validated like every storage key (no traversal, no hidden or metadata files, no directory listing), the stored content type with `nosniff` and a sandboxing CSP, active content (HTML, SVG, any `+xml`, scripts, however the type is spelled) as an `application/octet-stream` attachment, and an `ETag` with 304s. `node strut storage:link` links `public/storage` to the public disk for apps that serve `public/` with a web server or CDN (`links` in `config/filesystems.ts` overrides it); it never replaces a real folder and needs `--force` to re-point an existing link.

**Signed links of private disks** (`disk.temporaryUrl(key)`, default 300 seconds) are served by the app too, at the path the link uses: the path of the disk's `url`, else `/storage/<disk>` (the skeleton's `local` disk: `GET /storage/local/reports/q1.pdf?expires=…&signature=…`). Only a request that carries a `signature` is taken; a bad or expired signature answers 403, a missing file 404, and the file goes out with `Cache-Control: private, no-store`, `nosniff`, a sandboxing CSP and active content as an attachment. When a provider binds its own `StorageManagerToken` (`@strutvane/storage`), the framework mounts nothing and that package serves its own links.

**Is a disk private?** Each disk built from `config/filesystems.ts` carries `exposure`: `'public'` when it has a `url` or `visibility: 'public'` (served under `/storage`), when it is the disk named `public`, or when its folder is, contains or sits inside a folder a web server may serve (a `storage:link` target from `links`, by default `storage/app/public`, or the app's `public/` folder; symbolic links resolved), otherwise `'private'` (its files leave only through the app, signed links included). `storage.isPrivate(name)` (and `Storage.isPrivate(name)`) is true only for a disk that declares `'private'`; a disk added with `extend()` declares its own, `forTenant()` keeps its parent's, and an undeclared disk is not private. An unknown name throws, as `disk()` does. Packages that keep private data (privacy exports, backups) check it instead of reading the config themselves.

Listing a prefix on a `local` disk reads only that prefix's folder and stops after the page, so a small folder lists fast in a large disk.

## Working with files (RFC-0048)

Every disk the framework hands out (`Storage.disk()`, `manager.disk()`, `forTenant()`, `createLocalDisk()`, `createMemoryDisk()`) is a **`Filesystem`**: the disk plus Laravel's file operations. A disk that implements an operation natively is used as is (the local disk renames on `move`, an add-on's S3 disk copies server-side); otherwise the framework does it with the disk's basic methods, so every add-on disk gets every operation.

| Operation | What it does |
|---|---|
| `copy(from, to)`, `move(from, to)` | Same disk. Keeps type and visibility. Copying onto itself is a no-op. |
| `copyTo(disk, key, targetKey?)`, `moveTo(…)` | To another disk, in one stream. Refused between two tenants' disks (`storage_cross_tenant`) and onto a read-only disk. |
| `prepend(key, data)`, `append(key, data)` | Adds a line (`separator`, default `\n`); creates the file when missing. Reads the whole file: keep it to logs and small files. |
| `json(key, { maxBytes? })` | Parsed JSON (10 MiB limit, prototype keys refused), or `undefined` when missing. |
| `missing(key)`, `deleteMany(keys)` | |
| `files(dir)`, `allFiles(dir)`, `directories(dir)`, `allDirectories(dir)` | Folders are key prefixes (as on S3); the local disk also lists real, even empty, folders and never follows a link. The fallbacks stop at 10,000 keys (`max`). |
| `makeDirectory(dir)`, `deleteDirectory(dir)` | `deleteDirectory('')` is refused: it would mean every file. |
| `getVisibility(key)`, `setVisibility(key, visibility)` | |
| `path(key)` | Local disks only (`storage_operation_unsupported`, 501, elsewhere). |
| `download(key, { name?, headers? })`, `response(key, …)` | A `Response` with `Content-Disposition` (UTF-8 names as `filename*`), `nosniff`, a sandboxing CSP and `private, no-store`. `response()` is inline only for display-safe types; active content is always an attachment. Extra headers can't replace those (CR/LF refused). |
| `temporaryUrl(key, { expiresInSeconds?, contentType?, contentDisposition? })` | A signed link, 1 second to 7 days. The response overrides are inside the signature: changing, adding or removing one answers 403, and a served override still goes through the active-content rule. |
| `buildTemporaryUrlsUsing(builder)` | Your own links for this disk (a CDN, another route). The builder gets `{ disk, key, expiresInSeconds, expiresAt, contentType?, contentDisposition? }`; pass `undefined` to go back. |

### Scoped, read-only and read-through disks

```ts
// config/filesystems.ts
disks: {
  s3: { driver: 's3', bucket: env.string('AWS_BUCKET') },            // from @strutvane/storage
  videos: { driver: 'scoped', disk: 's3', prefix: 'path/to/videos' }, // keys live under the prefix
  archive: { driver: 'local', root: 'storage/archive', readOnly: true },
  media: { driver: 'read-through', primary: 's3', fallback: 'archive', throwOnPromotionFailure: false },
}
```

- **Scoped**: every key is validated before the prefix is added, so no key leaves it; results come back without the prefix. In code: `scopedDisk(disk, 'prefix', { name })`. `forTenant()` is a scoped disk with a tenant mark.
- **Read-only** (`readOnly: true` on any disk, or `readOnlyDisk(disk)`): every write fails with `storage_read_only` (403) before it reaches the disk; the parent's extra capabilities (such as presigned uploads) are not reachable through it.
- **Read-through**: reads try `primary`, then `fallback`; a file found only on the fallback is copied to the primary and served from there. `exists`/`stat` never copy. Writes go to the primary; deletes go to both (so a deleted file does not come back). When the copy fails, the read is served from the fallback, unless `throwOnPromotionFailure: true`.

Scoped and read-through disks are built when first used, so they may name a disk a package adds. `Storage.build({ driver: 'local', root: 'storage/imports' })` makes an on-demand disk with the same rules (it may not take a configured disk's name).

### Local permissions

Local disks set Laravel's file modes by default (from 0.8): private files `0o600` and folders `0o700` (only the app's account can read them), public files `0o644` and folders `0o755` (a web server running as another account can serve them). Change any of them per disk; each mode you leave out keeps its default:

```ts
local: { driver: 'local', permissions: { file: { private: 0o640 }, dir: { private: 0o750 } } }
```

Boot refuses world-writable modes and private modes that give anything to other accounts. A new file is created with its final mode before it is renamed into place; on `setVisibility` the mode is tightened before the file is recorded as private, and opened only after it is recorded as public. On Windows, modes only affect the read-only flag.

> **Upgrading to 0.8:** private files written from now on are `0o600` and new private folders `0o700`. If another OS account reads the storage folder (a backup agent, a second service), give it a group and set `permissions: { file: { private: 0o640 }, dir: { private: 0o750 } }`. Files already on disk keep their modes until they are written again or their visibility changes.

### Storage drivers from packages

A package adds a driver in its provider's `register()`; any disk in `config/filesystems.ts` can then use it:

```ts
override register(app: Application): void {
  app.make(StorageDriverRegistryToken).extend('gcs', (settings, context) => createGcsDisk(settings, context))
}
```

The factory gets the disk's settings and `{ name, root, exposure }`, and must return a disk with that `name` (and may not claim `exposure: 'private'` when the settings make it public). Built-in names can't be taken, a name can be registered once, and only before storage is built. The framework mounts signed links only for its own disks; a package driver signs and serves its own.

### Testing

```ts
const reports = Storage.fake('reports')          // in-memory, this app only
await exportReport()
await reports.assertExists('2027/q1.pdf')
await reports.assertCount('2027', 1)
await reports.assertMissing('tmp/draft.pdf')
await reports.assertDirectoryEmpty('tmp')
```

`Storage.persistentFake(name)` uses `storage/framework/testing/disks/<name>` and keeps its files between runs. A fake keeps the replaced disk's `exposure`. `assertEmpty()` checks the whole disk.

### `storage:unlink`

`node strut storage:unlink` removes the links `storage:link` made. It removes only links (never a real folder, never the files a link points at) and succeeds when there is nothing to remove.

Error codes: `storage_read_only` (403), `storage_cross_tenant` (403), `storage_operation_unsupported` (501).
