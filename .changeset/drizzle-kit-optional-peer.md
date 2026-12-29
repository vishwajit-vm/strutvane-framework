---
"@strutvane/framework": minor
---

drizzle-kit is now an optional peer dependency (`>=0.31.11 <0.32`) instead of a runtime dependency (#55, acceptance D-20). drizzle-kit 0.31 pulls `@esbuild-kit/esm-loader` → `esbuild@~0.18`, which `npm audit` reports as GHSA-67mh-4wv8-2f99, so every new app listed it although apps never ran that code. Migrations-first apps (`database/migrations`, the default since v2) no longer download it and get a clean `npm audit --omit=dev`.

Only the models-first (v1) migration planner (`planMigration`, the `app/models/*.model.ts` flow) and `createTestApp` from `@strutvane/framework/testing` use it, and they load it on demand. Without it they throw `MigrationError` with the code `drizzle_kit_missing` and the install command as its hint; a drizzle-kit that is installed but broken is reported with Node's own error.

**Action needed** only for projects that use `defineModel` migrations (`planMigration`) or `createTestApp`: add drizzle-kit yourself,

```sh
npm install --save-dev drizzle-kit@0.31.11
```

Apps created with `npm create strutvane` (migrations-first) need no change.
