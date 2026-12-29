---
"@strutvane/framework": minor
---

ORM timestamps come from the app's clock (RFC-0042 E2). `created_at`, `updated_at` and `deleted_at` (create, save, soft delete, restore) now use `configureOrm({ clock })`, and the `Application` sets it to the bound `ClockToken` at kernel boot, after every provider's `register()`, so a provider or test that rebinds the clock is honoured. Shutdown puts the system clock back unless a later app has set its own. `OrmConfig` gains `clock` (default: the system clock); a value that is not a `Clock` is refused by `configureOrm`, and a clock returning anything but a finite number is refused before a row is written.

**Behaviour change, tests only:** production is unchanged (the default clock is the system clock), but tests that bind a fake `ClockToken` now see its time in rows. The setting is process-wide, so two apps booted in one worker share the clock of the one booted last. `timeout()` deadlines and UUIDv7 keys stay on the system clock. Documented in `docs/orm.md` ("Timestamps and the app clock").
