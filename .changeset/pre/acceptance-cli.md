---
"@strutvane/framework": patch
---

CLI fixes from the 2026-12-01 acceptance run:

- `node strut add <package>` installs first-party packages by their bare name while the framework is a `next` pre-release: those releases are on npm's `latest` (decision #131) and the `next` dist-tags are gone. `canary`-style pre-releases still name their tag.
- `make:policy` (`default` template) keeps the admin `before()` bypass the admin-only fallback gave, so admins don't lose create, update and delete when the file appears; `--template readonly` is now read-only for everyone, admins included (it used to be the same file as `default`).
- The registry accepts class policies (`export default class CustomerPolicy { … }`), so `make:*` no longer warns `unexpected_default_export` and `node strut routes` no longer fails on them.
- Singular names: `warehouses` → `Warehouse` (was `Warehous`), `databases` → `Database`, `houses` → `House`.
