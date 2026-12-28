---
"@strutvane/framework": patch
---

`node strut <command>` in an app starts about twice as fast (#35). The root entry (`@strutvane/framework`, which every app's `bootstrap/app.ts` imports) re-exports the v1 schema compiler, and that file imported drizzle-orm (136 modules) at load, so every app command (`list`, `route:list`, `migrate:status`, `queue:work`, …) and every app process paid for it although only v1 migration planning uses it. It now loads on the first compile. A CPU profile showed most of the start-up time is opening files and Node's module loader, so the number of modules matters most: `list` in a skeleton-shaped app now loads 242 modules instead of 377. No public API or behaviour changes. A test runs `list`, `route:list`, an app command, `--version` and help in a real app and fails if drizzle-orm, drizzle-kit, a database driver or a generator-only package loads; the dist smoke test checks the built root, `/database` and `/schema` entries the same way.
