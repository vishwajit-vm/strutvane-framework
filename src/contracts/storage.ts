/**
 * The storage contract ([RFC-0002](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0002-file-storage-and-uploads.md)).
 *
 * A {@link StorageDisk} is a place files live: a local folder, an S3 bucket, an Azure Blob
 * container. `@strutvane/framework` ships `local` and `memory` disks; `@strutvane/storage` adds the
 * cloud drivers. Code only ever talks to this interface, so switching disks needs no code change.
 *
 * @module
 */

/** Who may read a file directly by URL. Private is the default and the safe choice. */
export type FileVisibility = 'private' | 'public'

/** File contents accepted by {@link StorageDisk.put}. Streams are preferred for large files. */
export type FileBody = ReadableStream<Uint8Array> | Uint8Array | string

/** Options for writing a file. */
export interface PutOptions {
  /** MIME type to store. Uploads use the type detected from the file's bytes, never the browser's. */
  readonly contentType?: string
  /** Defaults to `private`. */
  readonly visibility?: FileVisibility
  /** Small, non-sensitive metadata stored with the file. */
  readonly metadata?: Readonly<Record<string, string>>
}

/** Information about a stored file. */
export interface StoredFile {
  /** Name of the disk the file is on, e.g. `"local"`, `"s3"`. */
  readonly disk: string
  /** The storage key, e.g. `"tenant-1/invoices/018f…"`. Never derived from a client file name. */
  readonly key: string
  /** Size in bytes. */
  readonly size: number
  /** MIME type. */
  readonly contentType: string
  /** Lowercase hex SHA-256 of the contents (integrity checks and optional dedupe). */
  readonly sha256: string
  readonly visibility: FileVisibility
  /** The original (sanitised) client file name, for display and downloads only. */
  readonly originalName?: string
  /** ISO-8601 timestamp of when the file was written. */
  readonly createdAt: string
}

/**
 * Options for {@link StorageDisk.temporaryUrl}. The two response overrides are Laravel's
 * `ResponseContentType` / `ResponseContentDisposition` (RFC-0048 §2.4): a disk signs them into the
 * link, so nobody can add, change or drop them afterwards.
 *
 * @example
 * const options: TemporaryUrlOptions = { expiresInSeconds: 600, contentDisposition: 'attachment; filename="q1.pdf"' }
 */
export interface TemporaryUrlOptions {
  /** 1 second to 7 days. Default 300. */
  readonly expiresInSeconds?: number
  /** The `Content-Type` the link answers with. Active content (HTML, SVG, scripts) is still a download. */
  readonly contentType?: string
  /** `inline` or `attachment`, optionally with a file name: `attachment; filename="q1.pdf"`. */
  readonly contentDisposition?: string
}

/**
 * Options for {@link StorageDisk.directories}.
 *
 * @example
 * const options: DirectoryOptions = { recursive: true }
 */
export interface DirectoryOptions {
  /** Every level below the folder, not only the next one. Default false. */
  readonly recursive?: boolean
}

/** One page of a listing. */
export interface FileListPage {
  readonly items: readonly StoredFile[]
  /** Pass to the next {@link StorageDisk.list} call; absent on the last page. */
  readonly nextCursor?: string
}

/**
 * A storage backend. Implementations MUST:
 * - stream (never buffer whole large files in memory),
 * - reject keys containing `..`, a leading `/`, backslashes or control characters,
 * - make `delete` idempotent (deleting a missing file is not an error).
 *
 * The members after `temporaryUrl` are **optional natives** (RFC-0048 §2.1): a disk implements the
 * ones its backend does better than `get` + `put` (S3 `CopyObject`, batch deletes, delimiter
 * listings). The framework's `Filesystem` view (`filesystem(disk)`) gives every disk all of them,
 * calling a native when present and a streaming fallback otherwise, so a disk written before these
 * members existed keeps working unchanged.
 *
 * Folders (`dir`) are written like keys without a trailing `/` (`'invoices/2026'`); results are
 * full paths from the disk's top level, sorted.
 */
export interface StorageDisk {
  /** Disk name as configured, e.g. `"local"`. */
  readonly name: string
  /**
   * `'private'` only when no file is reachable without the app (its signed links included);
   * `'public'` when a URL, a web server or `/storage` serves them. Absent: unknown, which callers
   * treat as not private (RFC-0029 §5.3). Set by whoever builds the disk: the framework from
   * `config/filesystems.ts`, a driver package for the disks it adds with `extend()`.
   */
  readonly exposure?: 'private' | 'public'
  put(key: string, body: FileBody, options?: PutOptions): Promise<StoredFile>
  /** Read a file as a stream. Rejects with a not-found error if it doesn't exist. */
  get(key: string): Promise<ReadableStream<Uint8Array>>
  exists(key: string): Promise<boolean>
  /** File information, or `undefined` if it doesn't exist. */
  stat(key: string): Promise<StoredFile | undefined>
  delete(key: string): Promise<void>
  list(
    prefix: string,
    options?: { readonly cursor?: string; readonly limit?: number },
  ): Promise<FileListPage>
  /** A permanent URL for a `public` file. Rejects for private files. */
  url(key: string): Promise<string>
  /**
   * A short-lived signed URL (default expiry: 300 seconds). For disks built from
   * `config/filesystems.ts` the app serves the link itself (the path of the disk's `url`, else
   * `/storage/<disk>`); a storage manager a provider binds (`@strutvane/storage`) serves its own.
   */
  temporaryUrl(key: string, options?: TemporaryUrlOptions): Promise<string>
  /**
   * True when every write is refused (a `readOnly` disk, RFC-0048 §3.2). Absent: writable. The
   * framework's operations check it before writing, and `copyTo` refuses a read-only target.
   */
  readonly readOnly?: boolean
  /** Copy a file on this disk (overwrites `to`). Rejects with a not-found error for a missing `from`. */
  copy?(from: string, to: string): Promise<StoredFile>
  /** Move a file on this disk (overwrites `to`). Rejects with a not-found error for a missing `from`. */
  move?(from: string, to: string): Promise<StoredFile>
  /** Delete several files. Every key is validated before anything is deleted; missing keys are fine. */
  deleteMany?(keys: readonly string[]): Promise<void>
  /** Change a stored file's visibility. Rejects with a not-found error for a missing file. */
  setVisibility?(key: string, visibility: FileVisibility): Promise<void>
  /** Folders under `dir` (`''`: the top level), as full paths, sorted. */
  directories?(dir: string, options?: DirectoryOptions): Promise<readonly string[]>
  /** Make a folder. Object stores have no folders: there it only validates the name. */
  makeDirectory?(dir: string): Promise<void>
  /** Delete every file under `dir` (never `''`, the whole disk). Idempotent. */
  deleteDirectory?(dir: string): Promise<void>
  /** The file's absolute path on this machine. Only disks with real files implement it. */
  path?(key: string): string
}
