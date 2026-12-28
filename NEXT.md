# feat/model-deleted-event-91: `<model>.deleted` as the add-on cleanup seam (framework#91)

Worktree `packages/_work/fw-deleted-91`, cut from `origin/main` 8bb3336. One minor changeset
(`.changeset/model-deleted-key-text.md`), **not versioned** (targets framework 0.6.0).

## Finding: the event already existed
The v2 ORM has emitted `<singular table>.deleted` since 071c641 (2026-11-18). `delete()` (soft or
hard) and `forceDelete()` emit it after the outermost COMMIT through `Connection.afterCommit`. It
goes on `EventBusToken` as a `DomainEvent` with `tenantId` and `actor`, and is dropped on rollback.
activity-log already depends on it (hub RFC-0017 §3). What #91 found missing was small and
additive, so this branch adds no new event, hook or connection (integration map mechanism 4 as
it stands):

1. **Canonical key text**: `ModelEventPayload.keyText` plus the exported
   `canonicalKeyText(value, kind)`. Drivers return the same key as `number`, `bigint` or numeric
   `string` (and UUIDs in either case). Without one rule, every add-on would invent its own
   spelling.
2. **Pinned guarantees**: `test/database/orm/deleted-event.test.ts` on every engine covers
   soft/hard/forceDelete, tenant on the event, after-commit only, rolled-back transaction, a
   rolled-back savepoint inside a committed transaction, no mass-delete path in the builder, and
   `detach()` not being a model delete.
3. **Docs**: the TSDoc in `src/database/orm/events.ts` and `docs/package-authors.md` describe
   the seam.

## Design note: what still needs an RFC (not done here, by design)
- **At-least-once delivery.** The event is in-process and at-most-once, so a crash between
  COMMIT and the listener loses it. That needs the RFC-0006 outbox. Until then, add-ons keep their
  orphan sweeps (`media:clean` in media-library, and the equivalents in tags and activity-log).
- **Bulk deletes.** The v2 query builder has no `delete()`. Adding one changes the documented
  "mass writes emit nothing, as in Eloquent" rule that accepted RFC-0017 §3 and RFC-0035 §3 build
  on. Before any bulk delete lands, an RFC must pick one of: per-row events (needs `RETURNING`,
  or a key pre-select under a row lock on MySQL, which is gap 7 `lockForUpdate`, plus chunking
  and a cap), one `<model>.bulk_deleted` event carrying keys, or a refusal while listeners exist.
  The guard test fails when a `delete`/`forceDelete` appears on the builder, so nobody can add
  one by accident.
- **Database cascades.** Rows removed by `ON DELETE CASCADE` are never announced. A child
  record's attachments are only found by the sweep. Announcing them would need the ORM to walk
  the foreign keys before the delete (an RFC, and costly).
- **Model observers for app models (#45 item 3).** Not needed for cleanup: the bus event covers
  it without touching app classes. Keep #45 open for its other items.
- **Old values on update** (`original`, RFC-0017 gap 2): unrelated to deletes; separate.

## Verification (local, lane c)
- biome (changed areas), `tsc --noEmit` (root) and `tsc --noEmit -p test/database/orm`: clean.
- `vitest run test/database/orm/deleted-event.test.ts test/database/orm/events.test.ts test/http/wiring.test.ts` ×3: 99/99 each (PGlite, libSQL and the Docker PostgreSQL, MySQL and MariaDB servers; none skipped). Full evidence: GitHub CI (decision #151).

## Hub follow-ups (listed, not edited here)
- docs/17 §5, `<model>.created / .updated / .deleted` row: drop "*(not yet available to add-ons on
  the v2 ORM: framework#91)*". Say add-ons match `payload.keyText`, read `tenantId`, check `soft`,
  and keep a sweep until the outbox.
- RFC-0033 §11 gap 2 (and §2 "not in 0.1"), RFC-0035 §3 ("whether model events are an add-on
  seam is the open framework#91"), RFC-0022 gap 6: point at the released framework version.
