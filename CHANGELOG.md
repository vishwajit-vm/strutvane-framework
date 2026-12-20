# @strutvane/framework

## 0.5.6

### Patch Changes

- 5e077a5: Teams apps work with the generated files out of the box, the role map reaches generated CRUD resources, and a missing database GRANT says which statement to run.
  
  - **Generators know about teams (B-01, B-03, B-04).** With `config/tenancy.ts` `enabled: true`, `make:migration create_*_table` and `make:model` write `t.tenant()` (the app's tenant column), with a comment saying why; `--global` (`make:model --no-tenant`) writes data every team shares (`{ global: true }`). The generated seeder of a team table skips on `migrate` (no team is active there) with the command to seed one team, `node strut db:seed --class ProjectSeeder --tenant <team id>`, instead of failing on every run. `make:policy` writes rules by team role for a team table (new `--template team`; new helpers `currentTeam(user)` and `hasTeamRole(user, ...roles)` from `@strutvane/framework`), because the platform admin never reaches team rows.
  - **`migrate` refuses a table tenancy can't serve (B-01).** In a teams app, `migrate`, `migrate:fresh` and `migrate:refresh` stop before any SQL runs when a table with a model has no tenant column and is not `{ global: true }` (`validation_failed`, issue `tenant_column_missing`, naming both fixes). It used to apply it and print `registered: API … · UI … · menu …` for a resource that answered every request with an error. A table without a model is a warning; rollback is never refused.
  - **The role map reaches generated resources (B-02).** A generated CRUD resource without `app/policies/<model>.policy.ts` now asks the bound `PermissionProvider` (the `roles` of `config/auth.ts` with `@strutvane/auth`), admins always; without a provider only admins get in, as before. **Behaviour change:** in an app whose role map grants `*` patterns (for example a `member` role with `*.view`), those roles now reach generated resources that have no policy file, as `config/auth.ts` documents. Write a policy file to keep a resource admin-only. New contract `ResourceCatalog` (`/contracts`) and token `ResourceCatalogToken` (`/core`) tell the provider each resource's tenant and owner columns. Lists stay fail closed: a provider filter the API can't express exactly lists nothing, and every row is still checked with `view`. `node strut models` and `node strut permissions` describe the new fallback.
  - **A hidden column is explained to the developer (B-10).** Sending a `.hidden()` column to the generated API is still a 422 `unknown_field`, exactly like a name that doesn't exist (clients can't probe for hidden column names), but the app now logs one warning per column naming it and how to set it instead (a controller's `prepareForStore`, a model hook, or removing `.hidden()`).
  - **A missing GRANT is not a bug report (B-14).** PostgreSQL `42501` and MySQL/MariaDB access-denied errors (1044, 1142, 1143, 1227) in `migrate`, `migrate:*` and `db:seed` are a `database_permission_denied` error (exit code 5) whose hint is the statement to run (`GRANT CONNECT ON DATABASE …`, `GRANT USAGE, CREATE ON SCHEMA public …`, `ALTER TABLE … OWNER TO …`, `GRANT ALL PRIVILEGES ON \`db\`.* …`) and the `DB_MIGRATION_USERNAME` owner-role alternative, instead of "Unexpected error … report the bug".

## 0.5.5

### Patch Changes

- Clearer migration errors, and safe resume after an interrupted MySQL/MariaDB migration.
  
  - **Unknown migration methods explain themselves (D-19).** `t.name()`, `t.email('email')`, `.notNullable()`, `t.increments('id')`, `.unsigned()`, `.references('id').on('users')`, `schema.createTable(…)` and other Laravel/Knex names used to fail with "Replaying the migrations failed: t.name is not a function". Now `node strut migrate` names the migration file and line (`2026_…_create_people_table.ts:7:9`), the call, what to write instead (`Use t.string('name')`, "columns are required by default; use .nullable() for optional ones"), a did-you-mean for typos and the list of column types (new `SchemaError` code `unknown_method`). Any other error thrown by a migration's own code is reported with its file and line too (`migration_error`). TypeScript still refuses the same calls. `docs/database.md` lists the column types, modifiers and Laravel/Knex equivalents. (Inside a migration, `typeof t.someMethod === 'function'` is now true for any name; calling an unknown one throws.)
  - **`Model(table, options)` reports unknown options** (`fillabel`, Eloquent's `guarded`, `timestamps`, …) instead of ignoring them silently: a Node warning `STRUTVANE_UNKNOWN_MODEL_OPTION` with a did-you-mean or where that setting lives, once per model and key. It becomes the error `invalid_model_options` in 0.6; options that are not an object are that error already.
  - **Interrupted MySQL/MariaDB migrations resume safely (#53).** A run killed between a schema statement and its progress record left the statement applied but unrecorded, and the next `migrate` failed on it ("Duplicate column name"). The migrator now checks the next statement's effect in the database (table, column, index or foreign key present or not) and records and skips it when it is already applied (new event `already-applied`); a same-named object that doesn't match the statement (made by hand or by another branch) is never adopted; a database that matches neither state stops with `migration_interrupted`, naming the migration, the statement, what to check and the exact `UPDATE` to record it. Rollbacks get the same check, and are now marked as started before their first statement (a rollback whose first statement fails leaves the migration "ran"; `migrate` after a half-done rollback now points to `node strut migrate:rollback`). When the database server refuses a statement because what it creates already exists, or what it changes doesn't (a table, column, index or foreign key made by hand or by another app), the migrator remembers it, and a later run never takes a created table, column, index, foreign key or new name as its own: it stops with `migration_interrupted` and says to undo that change or record it on purpose (a drop refused because the object was already gone is still recorded and skipped). A run resumed with different statements than it started with (a framework update that compiles the migration differently) stops with the new code `migration_statements_changed`. The `migrations` table gets two nullable columns on MySQL/MariaDB for this (`rejected_at`, `statements_checksum`), added automatically to existing tables (waiting at most 30 s for the table, then saying which session to close); older framework versions keep working with it.
  - "Did you mean …?" hints skip names longer than 64 characters (no real name is that long, and comparing one costs time).

## 0.5.4

### Patch Changes

- `node strut dev` and `node strut start` no longer print a URL nobody can open (D-14). When the server binds a wildcard address (`0.0.0.0` or `::`, which `APP_HOST=0.0.0.0` does in Docker mode), the "Strutvane dev server", "Listening on" and "Server started" lines show `APP_URL` when it is an absolute http(s) URL, else `http://localhost:<port>`; only its origin and path are shown, never user info, a query or a fragment. The "Server started" log line keeps the bind address in a new `listen` field. A specific bind address (`127.0.0.1`, `10.0.0.5`, `::1`) is printed unchanged. New helpers `browsableUrl()` / `startedUrl()` in `runtime/server.ts` and `isWildcardAddress()` in `runtime/serve.ts` hold the one rule.

## 0.5.3

### Patch Changes

- `schedule:work` listens for SIGTERM/SIGINT before it prints "Running … every minute", so a stop signal sent right after start drains and exits 0 instead of killing the process.

- `node strut dev` restarts the server in Docker mode (acceptance D-03). With `STRUT_WATCH_POLLING=1` (set by the generated compose file) it polls the watched folders instead of relying on Node's `--watch-path`, whose file events never cross a Docker Desktop bind mount; edits and the files `migrate` writes restart it, one restart per burst.
- In a container (`STRUTVANE_IN_CONTAINER=1`), `node strut dev` names the `.env` keys whose value the container's environment overrides, and how to apply the edits (acceptance D-06). Real environment variables still win over `.env`, as in Laravel.
- A required `user_id`/`owner_id` foreign key to `users` no longer makes every create through the generated API fail (acceptance N-01). The generated controller sets it to the signed-in user on create (a client still can't send it: 422 `unknown_field`), `migrate` explains it in the model's comment and warns about any other required column a request may not send, and a NOT NULL violation is now a 422 `validation_failed` naming the column on SQLite, PostgreSQL and MySQL instead of a 500.
- A fresh app with no resources typechecks again (acceptance N-05): `routes/resources.gen.ts` no longer imports `Route` when it lists nothing (TS6133 under `noUnusedLocals`). A test now compiles everything `migrate` writes under the skeleton's tsconfig with none, one and many resources.
- `node strut doctor` no longer says an add-on's provider is not registered when `bootstrap/providers.ts` registers it through a wrapper in the app (`app/providers/charts.provider.ts`, what `install:charts` writes; acceptance N-10 / D-18). It follows the app's own relative imports a few levels deep, never outside the app.
- `node strut doctor` no longer warns about "different release trains" on every app with add-ons (acceptance N-11): add-ons have their own version lines. It now warns only when the installed framework is outside the range an add-on declares (`peerDependencies['@strutvane/framework']` or `strutvane.compat`), naming the add-on and the fix.
- `node strut add` with no name lists the catalogue (the `@strutvane` packages on npm, installed ones marked) instead of failing with a missing argument (acceptance N-12). Offline or on a registry error it exits 0 and says where to look.
- A boot failure no longer leaves the process hanging (acceptance N-13: `route:list` took over a minute to exit). `route:list` and the other commands that boot the app, `doctor`, `security:check` and `node strut dev`'s server now shut down the providers that did boot when a later one fails, closing their pools and timers.

## 0.5.2

### Patch Changes

- Docker apps on Windows and macOS now find their project inside the app container. Docker Desktop shows a bind-mounted project as owned by root, while the container runs as the `node` user, so the CLI found no project there and loaded no package commands (`node strut auth:migration` was "unknown" during setup). Inside the Strutvane dev container (`STRUTVANE_IN_CONTAINER=1`) a root-owned project folder is now accepted; everywhere else the folder must still belong to the user running the command.

## 0.5.1

### Patch Changes

- dbac0ae: Fix: trusted CSRF origins and exceptions in `config/session.ts` now work. The 0.5.0 notes told you to list a front end on another origin in `csrf.origins` in `config/session.ts`, but the application built in `bootstrap/app.ts` ignored that setting, so a single-page app listed there still got 419 `csrf_token_mismatch` on every signed-in write. Only `withMiddleware((m) => m.validateCsrfTokens({ origins }))` worked.
  
  Now both places work and are merged, so you can use either:
  
  ```ts
  // config/session.ts
  export default defineConfig((env) => ({
    cookie: env.string('SESSION_COOKIE', 'my_app_session'),
    csrf: {
      origins: ['https://spa.example.com'], // front ends on another origin
      except: ['api/webhooks/*'], // callbacks a third party posts to
    },
  }))
  ```
  
  (make sure `config/index.ts` lists `session`), or in `bootstrap/app.ts`:
  
  ```ts
  .withMiddleware((m) => m.validateCsrfTokens({ origins: ['https://spa.example.com'] }))
  ```
  
  A listed origin still needs the CSRF token (`X-XSRF-TOKEN`); it only stops the `Origin` check from refusing it. If you use `@strutvane/auth`, list the same origin in `auth.trustedOrigins` too, so it can sign in.
  
  The setting is checked at boot, like `validateCsrfTokens()`: an origin must be exactly `scheme://host[:port]`, so `*`, `null`, a path or a `user@` part stop the app with an `insecure_configuration` error that names `config('session.csrf')`. So do an unknown key (for example `origin` instead of `origins`), a value that isn't a list, and `csrf: false`: the application has no app-wide switch to turn CSRF off (it was silently ignored before); opt a route out with `.withoutMiddleware('csrf')` or list callback paths in `csrf.except` instead.

- The deprecation warnings for renamed and uppercase error codes no longer say they stop working "in 0.3"; they still work in 0.5 and will be removed in a later release.
- The `Hash` facade's `facade_not_available` error no longer promises the facade "in Strutvane 0.3"; it now says the facade is not built yet, and its hint no longer names a version.
- 5dced50: Database connection and pivot follow-ups:
  
  - PostgreSQL 14+: every pooled connection gets `client_connection_check_interval` (new `DB_CLIENT_CHECK_INTERVAL_MS`, default 1000 ms; `0` leaves the server's setting; `pgDriver(settings, { clientCheckIntervalMs })`), so a statement whose connection was closed (for example after the client-side query timeout with `DB_STATEMENT_TIMEOUT_MS=0`) stops on the server too. It is a startup setting of each connection, added only after the pool's first connection checked (transaction-locally) that the server has and accepts it, so older servers keep working as before. Behind a connection pooler (PgBouncer) set `DB_CLIENT_CHECK_INTERVAL_MS=0`: the server watches the pooler's connection, not the app's. A statement that failed without a server error code (node-postgres' `query_timeout`, a lost connection) now always gets its connection closed instead of returned to the pool, and `query_timeout` is reported as `query_timed_out` (never retried) instead of a retryable error. The `DB_STATEMENT_TIMEOUT_MS=0` boot warning describes this correctly.
  - `orphans` (and a logged warning) now also counts a connection given up by the client-side query timeout without that check in force, and an aborted statement's connection the server did not close within 5 s. A MySQL/MariaDB connection that does not answer the session-limit read is closed but no longer counted: nothing of the caller's was sent.
  - MySQL/MariaDB pools set TCP keep-alive after 30 s of silence by default (`keepAliveInitialDelay`; the app's own value wins).
  - New optional `DB_RELEASE_CEILING_MS` (off by default; also `releaseCeilingMs` on both drivers): the longest any released connection waits for its aborted statement, whatever the server limits (it matters most where none is known); past it the connection is closed and counted in `orphans`.
  - A pooled session follows every statement it is running, not only the last one, before its place is given back.
  - MySQL/MariaDB: a statement that starts with an executable comment (`/*! … */`, `/*M! … */`) is no longer taken for a `SELECT`. Reading the session's own limit caches "unknown" only when the server doesn't know the variable or the account may not read it; any other failure is the statement's own and is not cached. The README notes that MySQL's `MAX_EXECUTION_TIME` doesn't cover a `SELECT` that calls a writing stored function.
  - `node strut migrate` warns about each pure pivot table without a unique index on its two keys, with the migration line to add (`t.unique(['product_id', 'tag_id'])`); only the index settles two requests that store the same link at once. The README documents that pure pivots have no soft deletes, so there are no trashed links.

## 0.5.0

### Minor Changes

- f3f8348: Add-ons can now add admin pages to `@strutvane/ui` without shipping any UI code (RFC-0016, framework part).
  
  An add-on describes each page as a **screen entry**: an id, a title, a sidebar slot, a generic screen type (`table-timeline` for a newest-first table with filters, tabs, a detail panel and drill-down links; `widget-grid` for a grid of stat and chart widgets) and the JSON endpoints the page reads. It registers the entry in its provider's `boot()` with `app.make(ScreenRegistryToken).for('@acme/billing').add({ … })` (`ScreenRegistryToken` from `@strutvane/framework/core`, types in `/contracts`). The manifest at `/.well-known/strutvane.json` then lists the screens the signed-in user may see under a new `screens` member, with `screensVersion: 1`.
  
  - **Deny by default.** Each screen names a permission (asked of the app's permission provider; with none installed it is denied), a `visible` check, or both. A screen with only a `visible` check must use `audience: 'platform'` (outside any tenant); those are never shown to users acting in a tenant, and their check must look at the user itself, because `platform` is not a role. Visitors who are not signed in see no screen, unless a platform screen explicitly opts guests in (`guests: true`) and its `visible` check admits them, for an add-on's local mode. Such a check must not rely on a loopback client address alone (behind a same-host proxy without `trustProxy` every request looks local): require `APP_ENV=local` too. A check that fails, answers something other than `true`, or takes longer than 250 ms hides that one screen and is logged at most once a minute. The permission and the check are never sent to the browser, and every endpoint still checks access itself.
  - **Mistakes stop the boot, with a fix.** Endpoints must be paths on the same site (no other host, no `..`, no query string). In a screen type the framework doesn't know, members named `endpoint`, `href`, `url`, `src`, `link`, `action` or ending in `Url`/`Href` must be such paths too, and other strings can't start with a `scheme:` or `//` or contain a backslash or a control character. Ids are namespaced by package (`registry.for('@strutvane/inspector')` can only add `inspector` and `inspector.*`), so two add-ons never pick the same id by accident; the name passed to `for()` is not verified, so this is not a trust boundary between add-ons. A duplicate id or path, a path that clashes with a resource page, the API or a route, a label key that no message catalog defines, or adding a screen or a sidebar link after boot are reported with the package's name.
  - **Translated per request.** Labels are message catalog keys (add the texts with `app.addMessages`), resolved in each request's language. They are always plain text: control and direction-changing characters are removed and lengths capped.
  - **Install order never matters.** Screens are sorted by sidebar group, order and id, and links to screens the user can't see, or that aren't installed, are removed.
  - **Sidebar links from `app.navigation` are served too**, as a `navigation` member: entries with a permission are shown when the permission provider allows them, entries without one to every signed-in user, and entries whose path leads off-site are dropped. `app.navigation.add()` must now be called before the app has booted (in a provider), like screens.
  - **Additive.** `manifestVersion` stays `1`; an app without screens or sidebar links serves the manifest exactly as before, and older versions of `@strutvane/ui` ignore the new members.
- 7dd194a: Many-to-many relations are now described in the manifest, so the admin can show and edit a record's links, for example a product's tags (RFC-0011, acceptance H-02).
  
  Until now a pure pivot table such as `product_tag` had an API but no screen, and nothing in `/.well-known/strutvane.json` told the admin it existed. Now each resource may carry an optional `relations` list. Every entry names a `belongsToMany` relation that `node strut migrate` allow-listed in `resources.json`: the related resource and its title field, plus the pivot's API path, its two keys, the largest page size the list APIs accept (`maxPerPage`) and what the signed-in user may do with links (`list`, `attach`, `detach`). `@strutvane/ui` uses it to list linked records and add or remove links through the pivot's own API, which still checks every request.
  
  - **New contract types** in `@strutvane/framework/contracts`: `ResourceRelationDescriptor`, `PivotDescriptor`, `PivotCapabilities`, and the optional `ResourceDescriptor.relations`.
  - **Per user, deny by default.** A relation is described only when the related resource is in that user's manifest, the pivot is served under the API base path, its two keys are different visible id fields pointing at the two tables' primary keys, and the user has at least one link capability. The capabilities mirror the API's own checks: the pivot's policy, `viewAny` and `update` on both linked resources, and a pivot row id to list and remove links by.
  - **Checked last.** After everything else that shapes the manifest (including `manifest.build` hooks), a relation whose related resource is gone is dropped, and a title field that is no longer described falls back to `id`. Nothing is ever widened.
  - **Each link is stored once.** Creating a link that already exists on a pure pivot, or moving one onto it, now answers 422 `validation_failed` with one `unique_combination` issue naming both keys, even without a unique index on them. Before, a pivot without that index stored the link twice; with the index the answer is unchanged. `t.unique(['product_id', 'tag_id'])` is still recommended, because it also settles two requests racing.
  - **Additive.** `manifestVersion` stays `1`, a resource without such a relation has no `relations` member, and older clients ignore it.
- 2cf7b23: Query builder aggregates (RFC-0014):
  
  - `sum()`, `avg()`, `min()`, `max()` and `count(column)` next to `count()`. Integer and decimal sums come back as exact decimal text at the column's scale (`"1250.50"`), so money never rounds through a JavaScript number; averages of integer and decimal columns are computed exactly with `scale + 4` decimals, identical on every engine.
  - `aggregate({ by, values, orderBy, limit }, { maxGroups })` with the spec helpers `sum`, `avg`, `min`, `max`, `count` and `bucket(column, 'hour' | 'day' | 'week' | 'month', { timeZone: 'UTC' })` from `@strutvane/framework/database`: one statement, typed rows, NULLs last, ties broken by the group keys, weeks starting on Monday. More groups than `maxGroups` (default `configureOrm({ maxAggregateGroups: 10_000 })`) are refused with `aggregate_too_many_groups`, never truncated.
  - `selectRows(...columns)` returns plain, frozen, typed rows of just those columns (model casts applied, no instances), for lists and charts. Hidden columns, `with()`, `withCount()` and `cursorPaginate()` are refused after it. (Eloquent's `select()` returns partial models; that name stays free.)
  - `withSignal(signal)` and `timeout(ms)` on the builder, covering every statement of the read including the eager loads of `with()`. A wait for a pooled connection stops at once, a statement is never sent after its signal fired, a running statement rejects at once, and a transaction in which a statement was cancelled can't commit. The error is `QueryAbortedError` (`query_aborted`, or `query_timed_out`; HTTP 503 if it escapes a handler), never retried; when the driver failed with its own error, that error is its `cause`. An aborted statement's connection is destroyed and its pool place is given back only once the statement has ended and the server has closed the connection (when the server's own limit for the statement is known, at most that limit plus 6 s, then it is closed by force and a warning is logged; with no known server limit the place is held until the statement ends, and an aborted MySQL write without server cancel may still commit). Every statement with a signal or time limit carries a server-side time limit (PostgreSQL `statement_timeout`, MySQL `MAX_EXECUTION_TIME` on reads, MariaDB `max_statement_time`), rounded down to a few fixed steps and never raising a lower limit already in force; on PostgreSQL a tenant read with `timeout(ms)` gets a transaction-local `statement_timeout`. New `DB_STATEMENT_TIMEOUT_MS` (default 5000, 0 = none) sets the limit for statements without their own `timeout(ms)`. mysql2 now keeps at most 256 prepared statements per connection (instances × pool size × 256 must stay below the server's `max_prepared_stmt_count`). When no server-side limit is known (`DB_STATEMENT_TIMEOUT_MS=0`, a MySQL write) a cancelled statement keeps its pool place until it ends, and the app warns at boot about `DB_STATEMENT_TIMEOUT_MS=0`. Without server-side cancel, an aborted MySQL write may still commit. SQLite and PGlite can only check before and after a statement.
  - Server-side cancel is opt-in: `DB_QUERY_CANCEL=true` (or `cancel: true` on `pgDriver`/`mysqlDriver`) also stops a running statement with a PostgreSQL CancelRequest or MySQL/MariaDB `KILL QUERY`, at most `DB_MAX_CANCELS` (0–64, default 2) at once per pool with the rest queued. Keep it off behind PgBouncer in transaction pooling or a MySQL proxy until proven there. Invalid values of either key are refused at boot, naming the key.
  - The driver contract gains optional fields (`Driver.acquire({ signal })`, `DriverSession.run(sql, params, { signal, timeoutMs })`, `RunOptions.signal` / `timeoutMs`); drivers that ignore them keep working.
  - Generated types (`.strutvane/types/models.d.ts`) now carry each column's kind, so `sum('title')`, `bucket('status', 'day')` or a text group key fail to compile, and a `double` column's sum is typed `number`. Run `node strut migrate` (or `sync`) to regenerate them; older generated types keep compiling and are checked at run time.
  - New problem codes with catalog messages: `aggregate_too_many_groups` (422), `aggregate_out_of_range` (500), `query_aborted` and `query_timed_out` (503).
  - Aggregates and `selectRows()` are scoped exactly like `get()` (tenant, soft deletes, global scopes, relation joins), refuse hidden columns with the same answer as a missing one, and refuse columns of the wrong kind with `not_aggregatable` or `invalid_bucket` (HTTP 400).
  - **Warning:** in 0.5.0, aggregate columns, group keys, buckets and `selectRows()` columns must be written in app code, never taken from request input (`?groupBy=`, `?sum=`, `?fields=`). Readable-field checks (RFC-0014 §3) arrive in a later release; today only hidden columns are refused.

### Patch Changes

- 05266b8: fix: the CSRF check also compares the Origin header on API writes. An unsafe request (POST, PUT, PATCH, DELETE) that carries the session cookie and an `Origin` header now needs that origin to be the app's own (`APP_URL` or the request's own origin) or one listed in `csrf.origins`, the same origins the auth endpoints accept for sign-in and sign-out. Otherwise it is refused with 419 `csrf_token_mismatch`. Requests without an `Origin` header and bearer-token requests are unchanged. If your front end runs on another origin, list it in `csrf.origins` in `config/session.ts`; behind a proxy that rewrites `Host`, set `APP_URL` to the address the browser uses.
- 5685602: `node strut env:check` (and `doctor`) no longer warn about keys that are empty in `.env` when `.env.example` leaves them empty too: the skeleton writes those empty on purpose, because an empty value means the default (a new app got 34 such warnings, for `DB_PORT`, `REDIS_URL`, `MAIL_EHLO_DOMAIN` …). An empty key that the example gives a value, and an empty `APP_KEY`, are still reported, and `--strict` still reports every empty key.
- ddf0cd7: The seeder `node strut make:migration create_posts_table --seeder` writes now works when the table has a required foreign key (the README's own example). Before, `migrate` left `category_id` as a comment in `post.factory.ts` when `categories` had no factory, and every `migrate` then warned "PostSeeder failed and was rolled back: NOT NULL constraint failed: posts.category_id". Now `migrate` creates `database/factories/category.factory.ts` from the categories migration (when `app/models/category.ts` exists and a valid fake row can be made, parents of parents included, never in a cycle) and fills `category_id: CategoryFactory`; it prints `Created database/factories/category.factory.ts from its migration: the posts factory needs a categories row for each row it makes`. A factory still exactly as `migrate` generated it (also 0.4's text) is generated again when that changes it, so following the comment (`node strut make:factory Category`, then `migrate`) fixes it too. The comment for a key that still can't be filled says exactly what to do, and a table that points to itself gets `.for(folder, 'parent_id')`.
- e519ec9: `node strut install:<name>` now works for every installed package that declares an installer (`strutvane.installer` in its package.json), as the add-on READMEs say: `npm install @strutvane/inspector`, then `node strut install:inspector`. It runs the same installer as `node strut add <name>` (same answers as flags, `--dry-run --diff`, the same compatibility and safety checks), without calling the package manager. The commands are found from the project's dependencies, never from a list of known names, and appear in `node strut list`. A package that ships its own `install:<name>` command (such as `install:auth`) keeps it. An `install:<name>` with nothing to run now says why and what to run instead: the package is not installed (`node strut add <name>`), is not a dependency of the project, or has no installer.
  
  `install:<name>` commands run only when typed by their full name: an abbreviation such as `node strut i:i` answers as an unknown command and suggests the full name. A name in the `install:` namespace belongs to the package it names, so only that package can define it (`install:auth` is `@strutvane/auth`'s, `install:strutvane-plugin-x` is `strutvane-plugin-x`'s); the same name from another package or the app, and aliases in that namespace, are ignored with a warning, whatever the install order.
- a737e4b: `node strut make:model` in an app now writes the feature test its `--test` flag (on by default) promised: `tests/feature/post.test.ts`, which boots the app in-process and imports the new model, like `make:test Post --model=Post` (an existing test is kept; `--no-test` leaves it out). `node strut help make:model` now starts with what the command does in an app (model, migration, factory, seeder, policy, feature test; the columns go in the migration) and its first examples are an app's; the field specs (`title:string[200]:required`, …), which only v1 projects (`strutvane.config.ts`) accept, follow, marked as such.
- e3188a0: `node strut add` and `node strut remove` on Windows no longer print Node's `DEP0190` deprecation warning ("Passing args to a child process with shell option true …"). The package manager is a `.cmd` file there and needs a shell; the CLI now builds that command line itself from the same checked arguments (only characters with no shell meaning are ever allowed), so nothing changes in what runs.
- 0eb8254: `node strut make:model Post` on a model whose table already has a create migration no longer writes a second `create_posts_table` migration, which made every later `migrate` and `migrate:status` fail with "The table "posts" already exists". It keeps the existing migration and says so ("Kept database/migrations/…_create_posts_table.ts: it already creates the posts table …"), and writes only what is missing (for example the policy). A table counts as created when a migration's `up()` calls `schema.create('<table>', …)` (or the file is named `…_create_<table>_table.ts`) and no later migration dropped or renamed it, so recreating a dropped table still works. `node strut make:migration create_posts_table` for such a table is refused (exit 4, `migration_exists`) with the command to use instead (`add_<column>_to_posts_table`, `make:seeder`, `make:factory`), and writes nothing. If an app already has such a duplicate (written by an earlier version), the error now names the migration that creates the table and says to delete the duplicate. For tools: `SchemaError` (from `@strutvane/framework/schema`) has a new optional `table` property, set on `table_exists` errors from `schema.create`.
- 925f99f: A foreign key to `users` (or another internal table), such as `posts.author_id`, is now consistent everywhere. As before (RFC-0009 §2), `users` is never included through the generated API, so `?include=author` stays refused. But the admin form no longer gets a relation picker with nothing to pick from: the manifest describes the field as a plain integer, with no `relation-picker` widget. `node strut migrate` no longer warns on every run that `Post.author()` "can't be included", a method it wrote itself. It says once, when it writes the method, that `author()` works in code (`await post.author().first()`) but can't be included through the generated API, and that the form shows `author_id` as a number.

## 0.4.2

### Patch Changes

- c4ac75a: `node strut <command>` starts with fewer modules (#35). `oxc-parser` (native binding), `magicast` (with `@babel/parser`), `@clack/prompts`, `diff`, `node-diff3` and `busboy` were imported by the CLI's command modules at startup although only a few commands use them; they now load on first use (`lazyRequire` in `src/support/lazy.ts` for synchronous code, `await import()` for the prompter). In a fresh 0.4.1 app, `node strut list` loads 705 modules instead of 753, and no longer loads any of these six packages (median of 5 runs on a loaded Windows laptop: 1,765 ms vs 1,858 ms, and 2,106 ms vs 2,255 ms in a second pair). No public API or behaviour changes: a missing package now fails where it is first needed, with Node's own error, and a failed load is retried on the next call. A source-scan test and the dist smoke test (`list` under a module-load hook) keep these packages off the startup path.
- 82595ed: `migrate` no longer crashes when a new model stub can't be written (#37). If another program holds the file (EBUSY/EPERM on Windows) or the file is read-only, migrate warns `Did not fill app/models/<name>.ts from its migration: … could not be written: <code>` and goes on; the migration itself has already committed. The stub stays untouched, so the next `node strut migrate` fills it. Stubs are now written atomically (temporary file + rename, keeping the file's mode), like the inverse relations since 0.4.1, so a crash or a full disk never leaves half a model.

## 0.4.1

### Patch Changes

- a83feac: Follow-ups from the 0.4 acceptance run (2026-12-06).
  
  - **`migrate` writes the parent side of relations (H-01, #28).** For each `belongsTo` it fills into a new model, `migrate` now also adds the inverse to the parent model, in the one-line shape includes need: `Customer.orders()` (`this.hasMany(Order, 'customer_id')`), and for a pure pivot such as `product_tag`, `Product.tags()` and `Tag.products()` (`belongsToMany`). `?include=orders` and `?include=tags` work after one `migrate`, with no hand edit. The method is only ever added at the end of the class, with one `import` line; nothing already in the file changes. It is skipped, with a warning showing the method to add by hand, when the model already declares the relation under any name, the name is taken, the class name is bound to something else, the file has no single `extends Model('<table>')` class, a pivot links a table to itself or has only one parent model, the parent is a framework table such as `users` (no API resource to include from), or the model file can't be written (read-only, or locked on Windows; `migrate` still succeeds). When the planned name is taken, the warning suggests `<name>Rows()`. Writes are atomic. A deleted method is never written back.
  - **A refused include tells the developer how to fix it (H-01).** The client message stays the short `Including "lines" is not allowed.`; the first refused include on each model logs a warning naming the conditions for an include (a one-line relation method, `node strut migrate` since it was added, permission to view the related records), without saying which one failed. In the `strutvane.config.ts` list parser, refused `include` names are now bounded: duplicates count once, more than 10 names is one `too_many_includes` issue, and names that are not plain identifiers share one `invalid` issue instead of being echoed back.
  - **`record_in_use` names the resource's singular label (H-03, #30):** "This customer is still referenced by other records.", not "This customers …".
  - **A duplicate under a composite unique index is one issue (H-04, #31).** `t.unique(['product_id', 'tag_id'])` now gives one issue `unique_combination` (path `[]`, `params.fields: "product_id, tag_id"`, message "This combination of Product and Tag is already taken.") instead of one `unique` issue per column. Single-column unique issues are unchanged. Clients that matched the per-column `unique` issues for a composite index should match `unique_combination`.
  - **`make:policy` names the model's real table (H-05, #32):** `make:policy ProductTag` reads `product_tag` from the model file instead of guessing `product_tags`; when the file names no single table, the comment says the name is a guess.
  - **`node strut dev` logs the real path of a changed `resources.json` (H-08, #34):** it watches the `.strutvane` folder instead of the file, because Node's watch mode logged a watched file as `….strutvane\resources.json\resources.json`.
- 038105a: `queue:work --max-time` stops on time in every wait (acceptance H-06, issue #33). The `--rest` pause between jobs is now cut to the time left, like the idle sleep and the error back-off already were (`--rest=60 --max-time=5` ran up to a minute late), and the limit is checked again right before a job is reserved, so no job starts past it even when the `queue:restart` read is slow. A running job still finishes, as in Laravel. `queue:work` now prints how long the app took to be ready and how long the worker ran (`app ready in 7.2 s`, `after 0 job(s) in 5.0 s`): `--max-time` counts work time from when the worker starts, after boot, and the acceptance run's 29–36 s were boot time (loading the app's modules on a busy machine), not a late worker.

## 0.4.0

### Minor Changes

- 17cfb9f: Relations come from the model (RFC-0009 as accepted 2026-12-06, acceptance F-11).
  
  **Includes and `resources.json`:**
  - Include names and the relations in `.strutvane/resources.json` are now the model's own relation methods. `Order.items()` is `?include=items`; before, the name was derived from the child table and gave 422.
  - Many-to-many works: `Product.tags()` (`belongsToMany`) is listed with `kind: "belongsToMany"` and its `pivot`, and `?include=tags` loads the related rows through the pivot under the related model's policy.
  - `node strut migrate` decides which methods are relations from the model file's syntax tree (oxc-parser): a plain method without parameters whose whole body is one `return this.belongsTo/hasMany/belongsToMany(…)`. The result is the allow-list in `resources.json`.
  - At runtime nothing parses identifiers. An include must be allow-listed, still have the one-`return` shape (an identifier-agnostic check, so minified builds work and a request never runs `sendInvoice()`), and still `describe()` the same relation. Otherwise it is refused with 422 (`include_not_allowed`). Without `resources.json`, nothing is includable.
  - **Drift** (a model edited without `migrate`) can't widen includes: the relation is refused and one warning per relation is logged, naming the fix.
  - Relations that aren't includable are listed under `skippedRelations` with the reason (`chained`, `shape`, `arguments`, `schema`), printed by `migrate` and logged once at boot.
  
  **Per-parent cap:** a `belongsToMany` include loads at most `configureOrm({ maxIncludedPerParent })` rows per parent (default 100). A cut is reported as `meta.truncated` on a list and the `Strutvane-Truncated-Includes` header on one record.
  
  **Pivot tables:** a pure pivot table (two foreign keys, plus only `id`, timestamps and the tenant column) keeps its API, but gets `"pivot": true` and `sidebar.hidden: true`. The manifest leaves it out, so the admin UI shows no screen or sidebar entry for it. Writing a pivot row now needs the pivot's own policy **and** `update` on both parent rows (before and after a PATCH, the stored row for a DELETE); otherwise 403.
  
  **New ORM APIs:** `Model.relationNames()`, `relation.describe()`, `configureOrm({ maxIncludedPerParent })`; `ResourceModel.present()` may return `{ truncated }`.
  
  **Upgrading:**
  - Run `node strut migrate` after upgrading, so `resources.json` carries the allow-list. Until then only relations already listed there that still match the model are includable (an app without `resources.json` has none).
  - Write relation methods as one-line returns to make them includable.
  - 0.4 is a new release line (a 0.x minor may break the API). The framework's own `strutvane.compat` is now `^0.4.0`, and the 0.4 CLI refuses add-ons that still declare `^0.3.0` (exit 7, `incompatible_package`). Keep apps on `@strutvane/framework@^0.3` until `@strutvane/auth`, `@strutvane/ui` and your designs have 0.4 releases.
  - Pivot writes that relied on the pivot's policy alone now also need `update` on both parents.
  - A resource with a model no longer lists foreign-key relations the model doesn't declare (they could never be included).

## 0.3.4

### Patch Changes

- 3f5843e: Follow-ups from the 0.3 acceptance run and docs review:
  
  - `node strut make:test <Name>` in an app writes a test like the skeleton's: `tests/feature/<name>.test.ts` boots the app in-process and sends requests to `app.handle()` (migrating the test database first when the app has `tests/support/test-database.ts`), and `--unit` writes `tests/unit/<name>.test.ts`, which boots nothing. It used to write the old `createTestApp({ resources: [] })` template. A trailing `Test` word is dropped from the name (`OrderTotalsTest`, `order-totals-test`; `Latest` stays `latest`), `--model=<Model>` imports the app's model, an existing file is kept unless `--force`, and `--e2e` is refused in an app (it has no Playwright set up). The generated files type-check under the app's strict tsconfig.
  - The list-query docs now say what the parser does: a multi-value filter repeats the key (`filter[status][in]=draft&filter[status][in]=sent`); a comma is part of the value, never a separator.
  - The `queue_job_unknown` hint names the two real ways to register a job: export it from a file under `app/jobs/`, or call `app.make(QueueManagerToken).jobs.register(Job)` in a provider's `boot()`. It used to name `app.jobs.register`, which doesn't exist.
  - The `MAIL_LOG_BODIES` docs match the code: unset or empty, the `log` mailer writes the subject, addresses, attachment names and bodies in the development environments (`local`, `development`, `testing`, `test`) and not in any other; `true`/`1` or `false`/`0` win in any environment.
  - Configured framework table names are treated as internal: the table names set in `config/queue.ts`, `config/cache.ts` (a `database` store) and `config/notifications.ts` get no generated resource, sidebar entry or route, also when their migration was generated before the `{ internal: true }` flag existed. `migrate`, `migrate:*` and `sync` now read (run) those three config files as the app does, so a config file that throws stops them with `config_file_unreadable` naming the file; the app applies the same names at boot.

## 0.3.3

### Patch Changes

- 514d2a4: Fix: `APP_ENV=testing node strut migrate` (and `migrate:status`, `migrate:rollback`, `migrate:reset`, `migrate:refresh`, `migrate:fresh`, `db:seed`) now work on the test database. The commands built the default connection straight from `DB_*` and never applied `DB_TEST_DATABASE`, so they changed the development database even though `APP_ENV` was resolved correctly (process environment first, then `.env`).
  
  - One switch for the app and the commands (`foundation/test-database.ts`): under `APP_ENV=testing` the database is `test_database` from `config/database.ts`, else `DB_TEST_DATABASE` (`DB_<NAME>_TEST_DATABASE` for an extra connection). The app now also falls back to `DB_TEST_DATABASE` when `config/database.ts` sets no `test_database`.
  - Fail closed, with `test_database_required` and the key to set:
    - a test database that is set but not reached (the same database as `DB_DATABASE`, however the path or name is spelled, or a `DB_URL` / `DB_MIGRATION_URL` that names its own database and wins) refuses every database command;
    - with no test database at all, `migrate:fresh`, `migrate:reset`, `migrate:refresh` and `migrate:rollback` refuse, while `migrate`, `migrate:status` and `db:seed` warn and use the database the app itself would use.
- 32778f3: Framework bookkeeping tables are treated as internal: the migrations written by `queue:table`, `notifications:table` and `schedule:table` now create their tables with `{ internal: true }` (`schedule_locks` also `{ global: true }`, like the cache tables), and the default names `notifications`, `schedule_locks`, `queue_locks`, `queue_outbox`, `queue_completed` and `job_batch_jobs` join `INTERNAL_TABLES`. Like `jobs` and `cache`, they get no generated resource, sidebar entry or auto resource controller, also when renamed in config.
- e02d138: A busy or briefly unreachable database now answers 503 `service_unavailable` with `Retry-After: 2` instead of a bare 500 `internal_error`. This covers an exhausted pool (node-postgres "timeout exceeded when trying to connect"), connect, statement, lock and query read timeouts, lost or refused connections, server shutdowns, too many connections, and deadlocks or serialization failures, on PostgreSQL, MySQL/MariaDB and SQLite (busy/locked). Before, a CRUD `DELETE` on a starved machine answered 500. That told clients the app was broken when retrying the same request would have worked. The driver's message still goes only to the server log. Bugs and configuration mistakes (syntax, permissions, an unknown host, a protocol violation) stay 500.

## 0.3.2

### Patch Changes

- Fixes from the 0.3 acceptance run:
  
  - `queue:work`, `queue:failed`, `queue:forget` and `queue:flush` on an app without the queue tables stop with exit code 3 and `queue_tables_missing`, with the hint `node strut queue:table, then node strut migrate`, instead of an internal error.
  - `queue:work --max-time` also stops a worker that is waiting for jobs, and `queue:work --once` processes the next job, if there is one, then stops.
  - Generated files type-check under an app's strict tsconfig: `t.string('id', 64).primary()` (used by the `queue:table` migration) is typed, the factory stub has no unused parameters, and the `make:migration` alter and blank stubs have no unused ones either.
  - New factories are filled from their migration while they are still the untouched stub (fake values for each column a row needs), so the seeders `make:migration --seeder` writes work on the first `migrate`.
  - Seeders get `skip(reason)`: a skipped seeder is reported as `Skipped …`, never as seeded, and is not recorded, so `migrate` offers it again. The `--seeder` stub uses it.
  - `models` and `permissions` say that a table without a policy serves admins only (the generated controller's fallback).
  - `routes` in an app is the `route:list` listing, and `route:list` names the request hooks that answer paths before routing.
  - No false schema drift warning after `migrate:rollback`.
  - `filter[field]=value` in the generated CRUD API means `filter[field][eq]=value`, as documented.
  - `make:resource` in an app points to `make:controller <Name>Controller --resource`.

## 0.3.1

### Patch Changes

- fdbd18a: `node strut dev` passes explicit `server.fs` and `server.cors` options to Vite, limited to what the UI needs: `fs.strict`, `fs.allow` set to the UI root and the `node_modules` folders, `fs.deny` with Vite's own defaults plus the app's data folders (see the README), and no CORS, since the UI and the API share one origin. A project's `vite.config.*` can still add to `fs.allow` and `fs.deny`.
- fdbd18a: An `https://` `APP_URL` now makes the `XSRF-TOKEN` cookie `Secure` and turns on HSTS (in production), like the session cookie, also when no proxy is trusted. Applications read `TRUST_PROXY` (`config/app.ts` `trustProxy`) as the number of proxies in front of the app when `bootstrap/app.ts` does not call `trustProxies()` itself, and `node strut doctor` warns (`proxy-https`) about an `https://` `APP_URL` with no trusted proxy.
- fdbd18a: New `node strut make:controller <Name>Controller`: a plain controller in `app/http/controllers/`, or with `--resource` (or `--model=<Model>`) a CRUD controller extending `ResourceController`. Its `prepareForStore` sets `owner_id` from the signed-in user when the table has that column, and it keeps the admin-only fallback until the model has a policy. Named after the model, `node strut migrate` registers it in `routes/resources.gen.ts` in place of the generated controller; the command that file and the owner policy refer to now exists.
- fdbd18a: Responses for one user get `Cache-Control: no-store` by default: when an actor was resolved, the request carried `Authorization`, or the response sets a cookie (the `XSRF-TOKEN` cookie included). A `Cache-Control` the handler set is never replaced; `securityHeaders({ cacheControl })` changes the value (one a shared cache may store, such as `public`, applies to anonymous responses only) and `cacheControl: false` adds none.
- fdbd18a: The Node server has slow-client and connection limits: request headers within 15 s, the whole request within 130 s (the upload deadline plus margin), at most 100 headers parsed and at most 1024 open connections. Set them with `serve(handler, { limits })`, `config/app.ts` `server`, or `SERVER_HEADERS_TIMEOUT_MS`, `SERVER_REQUEST_TIMEOUT_MS`, `SERVER_MAX_HEADERS` and `SERVER_MAX_CONNECTIONS` in `.env`; `0` turns a limit off, and a value that is not a whole number stops the start with `invalid_server_limit`.

## 0.3.0

### Minor Changes

- 95aeb13: The 0.3 cache, Laravel's cache in TypeScript. `Cache` and `Cache.store(name)` now return a
  `CacheRepository` over any store (memory, file, the new `database` store, or a package's such as
  `@strutvane/redis`):
  
  - **Tenant-safe by default:** inside a tenant context (the request's tenant or `runWithTenant`)
    keys, tags and locks are that tenant's, so `Cache.remember('dashboard', …)` can no longer serve
    one tenant's data to another. `Cache.global()` is the explicit escape hatch,
    `Cache.forTenant(id)` names a tenant in jobs and commands; inside any request only the active tenant (trusted cross-tenant code passes `{ crossTenant: true }`). Stores scope themselves through an optional
    `forTenant()`; for stores without it keys are prefixed and a tenant-wide `flush()` is refused.
  - **API:** `get` with a fallback, `many`, `missing`, `putMany`, `forever`, `pull`, `ttl`,
    `increment`/`decrement` with a ttl, ttls as seconds or a `Date` (0 or less forgets),
    `flexible` (stale-while-revalidate), `tags()` with correct invalidation on every store, atomic
    `lock()` / `restoreLock()` (`get`, `block`, owner-only `release`, `forceRelease`), and a
    `RateLimiter` (`attempt`, `hit`, `tooManyAttempts`, `remaining`, `availableIn`, `clear`).
  - **JSON only:** values that JSON would silently change (functions, `BigInt`, `NaN`, `Map`, class
    instances, cycles) and prototype-pollution payloads are refused with
    `cache_value_not_serializable`; `max_value_bytes` per store (default 1 MiB) with
    `cache_value_too_large`. The memory store now hands out copies, never live references.
  - **Database store:** `{ driver: 'database' }` on SQLite, PostgreSQL, MySQL and MariaDB, with the
    `cache` and `cache_locks` tables from `node strut cache:table`. Keys are SHA-256 digests (no
    collation surprises), `add`/`increment`/locks are atomic without table locks.
  - **File store:** tenant folders, cross-process locks, `pruneStale()`.
  - **Bounded storage:** the file and database stores delete expired entries while writing (about one
    write in 100 deletes up to 100; `prune_odds` / `prune_limit` per store, `0` turns it off), and the
    file store deletes an expired file it reads. Schedule `cache:prune-stale` daily as well.
  - **One-time values:** `pull()` hands a value to exactly one of several concurrent callers.
  - Keys, tags and lock names with lone UTF-16 surrogates are refused (`cache_key_invalid`,
    `cache_tag_invalid`): hashed as UTF-8 they would collide with other keys.
  - The database store keeps every tenant in one table without row-level security (see the README).
  - **Commands:** `cache:clear --tags=a,b --tenant=<id>`, `cache:forget --tenant=<id>`,
    `cache:table`, `cache:prune-stale`.
  - **Schema builder:** `t.mediumText()` and `t.longText()` (MEDIUMTEXT/LONGTEXT on MySQL and
    MariaDB, TEXT elsewhere).
  - New exports: `CacheRepository`, `TaggedCache`, `CacheLock`, `RateLimiter`, `CacheToken`,
    `ManagedCacheService`, `DatabaseCacheStore`, `cacheTablesMigration`, `CacheError`,
    `LockTimeoutError`, the optional store capabilities (`TenantScopableCacheStore`,
    `CacheLockStore`, `PrunableCacheStore`) and their guards.
  
  Upgrading: code that typed `Cache.store()` as `CacheStore` keeps working (the repository has every
  store method; `.unscopedStore` is the raw store). Cached values that are not plain JSON now throw instead of
  being silently changed. Keys starting with `__sv:` are reserved.
- 95aeb13: Mail (0.3): the `Mail` facade is real now (it no longer throws `facade_not_available`). `Mailable` classes (`envelope()`, `content()`, `attachments()`), `Mail.to(…).cc(…).bcc(…).send(mail)`, `Mail.raw()`, `Mail.mailer(name)` and `Mail.fake()` with assertions. Transports `smtp` (no new dependency: STARTTLS, implicit TLS, AUTH PLAIN/LOGIN), `log` (subject, addresses and bodies only in local/testing) and `array`; add-ons register more with `MailDriverRegistryToken`. Config from `config/mail.ts` or Laravel's `MAIL_*` keys, checked at boot. `{{ placeholder }}` templates and the `html` tag escape by default and run no code; `Attachment.fromData()` / `fromPath()` with size limits. Security: header injection refused (CR/LF anywhere), strict addresses, no Bcc header, TLS required for remote SMTP outside local/testing and whenever credentials are set (`MAIL_ALLOW_PLAINTEXT=true` is the explicit opt-out), certificates always verified (`MAIL_TLS_CA` for a private CA), timeouts on every step, credentials never logged. Errors are `MailError` (`mail_invalid_message`, `mail_transport_failed`). New command `node strut mail:test <to>`. `queue()` hands mail to `MailQueueToken`, which a provider binds (the framework queue does not serialise a `Mailable` yet; see the 0.3 integration notes).
- 95aeb13: Notifications (0.3): the `Notification` facade is real now (it no longer throws `facade_not_available`). Notification classes (`static type`, `via()`, `toMail()`, `toDatabase()`, `toBroadcast()`, `shouldSend()`) or `defineNotification({ … })`, sent with `notify(user, n)`, `notifyNow()`, `Notification.send()` / `sendNow()` and on demand with `Notification.route('mail', address)`. Channels: `mail` (`MailNotification` with greeting, lines, one action button and catalog texts in the notifiable's locale, or any `Mailable`, through the mail manager), `database` (the `notifications` table from `node strut notifications:table`, tenant-scoped with PostgreSQL row-level security when tenancy is on) and `broadcast` (an interface for a realtime add-on, `NotificationBroadcasterToken`); add-ons register more with `NotificationChannelRegistryToken`. Channels are delivered independently (`notification_delivery_failed` carries every report), per-notifiable rate limits (`static rateLimit`), `afterCommit`, locales, domain events `notification.sent` / `notification.failed`, `Notification.fake()` with assertions. The in-app bell's API, `notificationRoutes()` (list with cursor pagination, unread count, mark read/unread, mark all read, delete): authenticated, only the signed-in user's own notifications in the request's tenant, identical 404s for foreign, missing and malformed ids. Stored data is plain JSON, size-limited, with secret-looking keys refused; ids are random UUIDs. `node strut notifications:prune`. Queued notifications go to `NotificationQueueToken` (bound to the app's queue at boot; see the 0.3 integration notes), and `manager.deliverQueued(job)` rebuilds only registered types.
  
  Also: `db.afterCommit()` callbacks now run in the async context they were queued in (tenant, request context, locale), outside the finished transaction, instead of in the context of whoever opened the transaction; a deferred notification is therefore stored, counted, queued and reported as the tenant of its `notify()` call, and the manager refuses to send one whose commit callback comes back in another tenant (`context_lost`). The bell's routes carry their own `csrf` and `throttle:api`, so they stay protected outside the `api` group. Link keys in `toDatabase()` / `toBroadcast()` data (`url`, `link`, `action`, `actionUrl`…) accept only `https:` URLs (`http:` in local/testing) or app paths (`invalid_action_url` otherwise).
- 95aeb13: Queues (RFC-0006): `defineJob` jobs with retries and backoff, timeouts, unique jobs, chains,
  batches, the transactional outbox, `afterCommit` dispatch and the tenant restored in the worker;
  signed plain-data payloads (no code, no secrets); the `database` driver (SQLite, MySQL, MariaDB,
  PostgreSQL), plus `sync` and `memory`; failed jobs; `config/queue.ts` and `QUEUE_CONNECTION`; the
  `Queue` and `Bus` facades; `node strut queue:table`, `queue:work`, `queue:restart`,
  `queue:failed`, `queue:retry`, `queue:forget`, `queue:flush`, `queue:clear`,
  `queue:prune-batches` and `queue:prune-outbox`; `Connection.afterCommit()` (with an `onRollback`
  callback); the `@strutvane/framework/queue` subpath, and `queueDriverContract` on `/testing` for
  add-on drivers.
  
  Robustness: a handler that outlives its timeout and grace is abandoned still reserved (never two
  attempts side by side) and `queue:work` exits with code 2, also when the handler keeps the process
  alive; the worker survives database errors by backing off; chain and batch follow-ups that fail
  never undo the job that ran; unique locks are per tenant; a copied jobs row, an edited
  `failed_jobs` column or a number JSON can't represent never steers a job.
  
  Reservations and finished jobs: a job `timeout` must be at most the connection's `retryAfter`
  minus 5 seconds; the worker renews the reservation before the handler and before `failed()`, and
  leaves a job for its next delivery when the reservation can't be renewed. Finished job ids are
  recorded in the new `queue_completed` table (7 days by default, `completed.retentionDays`) before
  acknowledging, so a later delivery of the same id doesn't run again and only completes its
  follow-ups; older jobs are moved to the failed jobs as `queue_job_expired`. `queue:retry`
  re-signs the job as a new one with an id derived from the failed one, and reports (and keeps) a
  record that doesn't verify. The schema check and `failed()` run in the job's scope and tenant
  with a deadline; a check that fails for a reason other than invalid data is retried. Batch
  callbacks are pushed before the batch is marked, members that couldn't be followed up come back
  to finish, and batch members respect `afterCommit` and `viaOutbox`. A savepoint that rolls back
  drops exactly its own `afterCommit` callbacks. Jobs run only on the queue and connection they
  were signed for, and the outbox relay routes by the signed job. Errors stored for failed jobs are
  redacted and bounded. A lock that can't be released never fails a job that ran.
- 95aeb13: 0.3 integration of queues, mail, notifications, the scheduler and the cache:
  
  - `Connection.afterCommit(callback, { onRollback })`: one implementation for model events, the queue and notifications. A savepoint that rolls back drops exactly the callbacks registered inside it (whatever order siblings registered theirs in) and runs their `onRollback` (the queue gives a unique-job lock back there). Callbacks still run in the async context they were queued in, failures still make `transaction()` reject after the commit, and a registration after the transaction ended is still refused; a queue dispatch refused that way now rejects and releases its unique lock (a batch is cancelled). New exported type `AfterCommitOptions`.
  - Queued notifications (`static queue = { … }`) run on the app's queue: the app binds `NotificationQueueToken` at boot and registers the job `strutvane.notification.send`, which a worker hands to `deliverQueued()`. A provider's own `NotificationQueueToken` still wins. Queued mailables (`Mail.queue()`) still need a provider binding.
  - An empty `QUEUE_CONNECTION=` (or a blank `default` in `config/queue.ts`) counts as unset, like every other empty `.env` key (#132): boot falls back to `sync` under `APP_ENV=testing`, else `database`, instead of stopping on a connection called "". A queued notification without its own `afterCommit` keeps the queue connection's `afterCommit` default.
  - `schedule.job(Job.with(data))` takes a queue job call and dispatches it through the app's queue; a refused payload fails the task.
  - Facades: `Queue`, `Bus`, `Mail` and `Notification` are all real; only `Hash` still says "coming in 0.3".
- 95aeb13: Add the task scheduler (`@strutvane/framework/schedule`), Laravel's task scheduling for TypeScript:
  `defineSchedule` in `routes/console.ts`, `Application.configure().withSchedule()` and
  `app.addSchedule()` for packages; `command()` (a `node strut` child process, no shell), `exec()`,
  `call()` (in-process) and `job()` (anything with `dispatch()`) tasks; cron expressions and
  Laravel's frequency helpers; per-task time zones with DST-safe due checks; `withoutOverlapping()`
  and `onOneServer()` through the new `schedule_locks` table (atomic on SQLite, PostgreSQL, MySQL
  and MariaDB, with expiry); `when`/`skip`, `environments`, maintenance mode, `runInBackground`,
  `timeout` (stops the whole process tree), hooks, output files and opt-in `logOutput()`; and the commands `schedule:run`, `schedule:work` (graceful
  SIGTERM), `schedule:list`, `schedule:test`, `schedule:table` and `schedule:clear-locks`.

## 0.2.0-next.6

### Patch Changes

- Generated CRUD API works out of the box (issue #13, end-to-end run of 2026-12-01):
  
  - `node strut migrate` and `sync` fill a new table's model while it is still the untouched stub `make:migration` wrote: `fillable` gets the migration's own columns, and each `foreignId('customer_id').constrained()` gets `customer() { return this.belongsTo(Customer, 'customer_id') }`. Keys, managed timestamps, soft deletes, the tenant column, secrets, hidden columns and privilege-like names (`is_*`, `*_at`, `*_by`, `role`, `plan`, `owner_id`, `user_id`) stay out and are listed in a comment. A foreign key whose parent table has no model gets no relation and stays out of `fillable`, so the app still boots. A model the developer changed is never rewritten.
  - The boot check for writable foreign keys (`unresolved_reference`) no longer reports "has no relation" when the relation exists but can't be used. It now gives the real reason: the related model's own options are invalid (for example `is_active` in its `fillable` without `allowSensitive`, the case in the issue), or the relation points at another table (`reference_mismatch`).

## 0.2.0-next.5

### Minor Changes

- The CSRF check is stricter: every unsafe request that carries the session cookie needs the session's token (`X-XSRF-TOKEN`, `X-CSRF-TOKEN` or a form's `_token`), as the security model describes; same-origin request headers are no longer accepted in its place. `Sec-Fetch-Site: cross-site` / `same-site` and a `null` or malformed `Origin` are refused even with a token, unless the `Origin` is the app's own or listed in `csrf.origins`. `@strutvane/ui` and the generated client already send the token; server-rendered forms need `csrf_field()` / `<CsrfField />`.

### Patch Changes

- CLI fixes from the 2026-12-01 acceptance run:
  
  - `node strut add <package>` installs first-party packages by their bare name while the framework is a `next` pre-release: those releases are on npm's `latest` (decision #131) and the `next` dist-tags are gone. `canary`-style pre-releases still name their tag.
  - `make:policy` (`default` template) keeps the admin `before()` bypass the admin-only fallback gave, so admins don't lose create, update and delete when the file appears; `--template readonly` is now read-only for everyone, admins included (it used to be the same file as `default`).
  - The registry accepts class policies (`export default class CustomerPolicy { … }`), so `make:*` no longer warns `unexpected_default_export` and `node strut routes` no longer fails on them.
  - Singular names: `warehouses` → `Warehouse` (was `Warehous`), `databases` → `Database`, `houses` → `House`.
- Generated CRUD API fixes from the 2026-12-01 acceptance run of a new app:
  
  - `node strut migrate` links `routes/resources.gen.ts` into `routes/api.ts` even when a comment in `routes/api.ts` mentions the generated file (the skeleton's does): it now looks for a real `import … from './resources.gen.ts'` that is used, not for the text. When the generated file exists but `routes/api.ts` does not use it, every migrate prints the two lines to add instead of staying silent.
  - The UI manifest (`/.well-known/strutvane.json`) lists resources that have no policy file for the admins the API serves them to (the generated controller's admin-only fallback); everyone else still sees nothing of them.
  - Manifest fields carry the column's literal default as `schema.default` (`{ type: 'boolean', default: true }`), so create forms can start from it.
- SQLite: a migration that adds or drops a foreign key column on a table other tables point at (`t.foreignId('warehouse_id').constrained()` with `dropConstrainedForeignId` in `down()`) no longer breaks `migrate` and `sync`. The table rebuild runs as SQLite documents it: foreign keys off outside the transaction, `PRAGMA foreign_key_check` before the commit (any broken reference rolls the migration back), foreign keys back on. Rows in the tables that point at it are kept, whatever their `ON DELETE` rule.
- Values a column can't hold are a 422 on the field on every engine, never a 500:
  
  - The generated validation checks a decimal's digits before and after the point against its `precision` and `scale` (`too_big`), and a `t.integer()` value against the signed 32-bit range it has on PostgreSQL and MySQL (`too_big` / `too_small`). The ORM's casts refuse the same values (`CastError`), for writes that skip the API.
  - New `ValueViolationError` (exported from `@strutvane/framework/database`): an engine's CHECK, out-of-range or too-long error on a write becomes a 422 `validation_failed` with an `invalid` issue on the columns the engine named.
  - New `ResourceField.precision` / `scale` (optional).

## 0.2.0-next.4

### Patch Changes

- `node strut models` shows app-relative policy paths when the project folder is reached through a link (on macOS the temp folder `/var/…` is really `/private/var/…`): the policy's resolved path is now compared with the resolved project root instead of cutting the root's length off it. Example credentials in tests and doc comments carry the secrets scanner's ignore marker.

## 0.2.0-next.3

### Minor Changes

- fb96202: Safer defaults for tenancy, routes, storage and logs.
  
  - **Hand-written SQL and tenancy:** with tenancy on, `connection.run(sql…)` and `whereRaw` that name a tenant table now need an active tenant even when none is set (before, no tenant meant no check). Without one they fail with `tenant_required`. Work with no tenant on purpose runs in the new `runWithoutTenant(reason, fn)` (exported from `@strutvane/framework/database`), reported to `onUnsafeTenancy` with `kind: 'scope'`. Migrations, seeders without `--tenant`, the `migrate`/`db:seed` family and an app's own console commands enter it for you; HTTP requests never inherit it.
  - **CSRF on package routes:** `app.addRoutes(routes)` without a middleware group now gets the `csrf` middleware, like the `web` and `api` groups. A webhook opts out with `.withoutMiddleware('csrf')`, shown in `route:list --security`.
  - **Storage layout:** the default `local` disk is `storage/app/private` (was `storage/app`, which held `storage/app/public`). Boot fails with `invalid_filesystems_config` when two local disks share a folder or nest. A local disk keeps its metadata and partial uploads beside its root (`<parent>/.strutvane-disks/<root name>/`), moving older in-root folders out on first use. `storage:link` refuses a folder holding files stored as private (`storage_link_private_files`). An overwrite never serves new bytes under the old file's metadata.
  - **Serving stored files:** inline only for display-only types (images, PDF, plain text, audio, video); everything else is an `application/octet-stream` attachment. A stored content type must be one media type (no list, quote or control character).
  - **XSRF cookie:** never added to a response a shared cache may store (`Cache-Control: public` or `s-maxage`).
  - **Logs:** error messages, stacks and causes are redacted by value in core's fallback logger too (connection strings, bearer tokens, JWTs, API keys, card numbers), as the logging pipeline already did.
  
  Upgrading: move files from `storage/app` (outside `public/`) to `storage/app/private`, or set `root: 'storage/app/private'` explicitly; a `config/filesystems.ts` whose `local` root is `storage/app` next to a `public` disk at `storage/app/public` must change.
- 8126a60: A generated app (`bootstrap/app.ts`) now runs end to end on one port (demo acceptance FW-1, FW-2, FW-3, FW-6, FW-9, FW-11, FW-14, DOCK-2).
  
  - `node strut dev` and `node strut build` boot the application instead of asking for a `strutvane.config.ts`. `dev` mounts the project's own Vite on the app's port (HMR included) and watches `app/`, `bootstrap/`, `config/`, `routes/`, `.strutvane/resources.json` and `.env`.
  - `node strut start` serves the built UI from `dist/web` next to the API: hashed assets cached for a year, `index.html` never cached, SPA fallback for navigations, a page CSP. New `Application.serveUi({ files | fallthrough })`: only `GET`/`HEAD` requests that no route or request hook answered, never under the API base path or the framework's own paths.
  - `GET /.well-known/strutvane.json`: the resource manifest `@strutvane/ui` loads its screens from, built from the app's `ResourceController` routes and `.strutvane/resources.json`, with per-actor capabilities from the same policies the API enforces. Private, never cached by a shared cache.
  - The server binds `--host`, else `config('app.host')`, else `APP_HOST` (the generated compose file sets `0.0.0.0`), else `127.0.0.1`. With a wildcard bind, request URLs use the loopback address, so the trusted-hosts check no longer refuses every request inside a container; the `Host` header is checked as before. A malformed `APP_HOST` stops the start with `invalid_app_host`.
  - `node strut doctor` checks that an application boots, that `.strutvane/resources.json` exists and that every installed add-on with a provider is registered in `bootstrap/providers.ts`; `node strut models` and `node strut permissions` read the application (resources.json; abilities, policies and the routes that use them); `registry:build` explains that an application has no registry.
  - New `node strut design:use <crisp|vivid>`: installs the design package, updates `config/ui.ts`, `resources/ui/main.tsx` and `strutvane.json`, removes the old design and keeps `theme.css`.
  - The 503 of maintenance mode is no longer reported as an error with a stack.
  - Logging moved into the framework (the `v2/logging` changes, merged here): logs go to `storage/logs` as `config/logging.ts` says.
- 8421ebc: The generated CRUD API works with ORM models (acceptance FW-5): `class CustomerController extends ResourceController<typeof Customer> { model = Customer }` and `resourceController(Customer)` serve list (filter, search, sort, pagination, opt-in totals, include, fields), show, create, update, delete and restore, with validation derived from the model, deny-by-default policies and the tenant scope.
  
  Authorization controls of `ResourceController`:
  - `index` ANDs the policy's list scope into the query: the new `Policy.viewScope(user)` returns `true`, `false` or constraints that say in SQL what `view` says for one record. Every listed row is checked against `view` once more. Boot stops with `view_scope_missing` when `view(user, record)` reads the record and the policy has no `viewScope`.
  - `store` and `update` write inside a transaction (new `ResourceModel.transaction()`), then read the row again and require `view` (and `update` after an update); a write that moves the row out of the caller's reach is rolled back with 403.
  - Every foreign key the client sends must name a row the caller may `view` under the related model's policy (422 `not_found` otherwise, the same answer as a missing row). The model says where a key points through its `belongsTo` (new `ResourceModel.reference()`); boot stops with `unresolved_reference` for a writable foreign key without one.
  - Field-level read rules: the new `Policy.readableFields(user)` limits the fields of lists, single records and included rows, and an unreadable field can't be filtered, sorted, searched or selected.
  - `?include=` shows only the related rows the related model's policy allows (its list scope and `view`), with its readable fields.
  
  New gate helpers: `listScope()`, `readableFieldsFor()`, `needsViewScope()`.
  
  **Breaking (pre-1.0, minor):**
  - `ResourceModel` has a new required `transaction(work)`: a hand-written model must run `work` in one transaction (the write and its re-check must roll back together). ORM models have it.
  - Boot stops with `view_scope_missing` for a policy whose `view(user, record)` has no `viewScope(user)`. Policies written by earlier `make:migration` / `make:model` have none: add `viewScope(user) { return user !== null }` (the same rule as their `view`), or regenerate them.
  - Boot stops with `unresolved_reference` for a writable foreign key the model can't resolve (`reference(column)`; ORM models: a `belongsTo` named like the column).
  - When `viewScope` lets through a row `view` refuses, the row is dropped and the page carries no `total`.
- df4c3ca: Database connection safety for every connection, the default `DB_*` one and each `DB_<NAME>_*` one (CONSISTENCY #132, ADR-0007 rule 4).
  
  - **TLS.** A server on this machine (loopback host or socket) may use any `DB_SSLMODE`; the local Docker setup (`DB_SSLMODE=disable`) keeps working. In production a server on another machine defaults to `verify-full`, and `disable`/`prefer` are refused unless `DB_UNSAFE_NO_TLS=true`; outside production `prefer` to another machine means `require`. A URL's `host`/`hostaddr`/`socketPath` parameters decide whether the server is on this machine. A URL's own `sslmode`/`ssl-mode`/`ssl` is read as the mode and removed from the URL handed to the driver; other `ssl*` URL parameters are refused.
  - **PostgreSQL runtime role.** When a connection opens, a role that is a superuser, has `BYPASSRLS`, is a member of such a role, or owns a tenant table is refused in production (`privileged_database_role`, accepted only with `DB_UNSAFE_PRIVILEGED_ROLE=true`) and logged as a warning elsewhere. A refused engine is closed and checked again on the next statement.
  - **Owner credentials for migrations.** `DB_MIGRATION_URL`, or `DB_MIGRATION_USERNAME` and `DB_MIGRATION_PASSWORD` (`DB_<NAME>_MIGRATION_*`), are used by `migrate`, `migrate:*` and `db:seed`, so the runtime role owns nothing. A password without a user is refused.
  - **`security:check`** reports `database:<name>`, `database-tls:<name>`, `database-migration-tls:<name>`, `database-role:<name>` and `tenancy:<name>` per connection (`--offline` skips the server checks). `tenancyAudit(db, { column })` takes the app's tenant column (`team_id` works) and counts membership in the owner role as owning.
  - The default connection's bad values now fail their first use as `invalid_database_config` (a `BootError` naming the keys), like the extra connections. Connection names whose keys would overlap (`migration`, `test`, `<name>_migration`/`<name>_test` next to `<name>`) are refused.
  - New exports: `migrationSettings`, `tlsReport`, `isLoopbackHost`, `inspectRuntimeRole`, `runtimeRoleReasons` and their types (`/database`); `auditConnection`, `AuditDatabase`, `TenancyAuditOptions` (root).
- c887bca: `node strut make:policy <Model>` works in migration-first apps and writes a class policy (`--template default`, `owner` or `readonly`). Generated policies pair `view()` with `viewScope()`, so the CRUD API lists exactly the rows `view()` allows; the `owner` template's comment describes what the API enforces (list scope in the database, a re-check after every write).
- cbe33bb: In development (`APP_ENV=local`) `node strut migrate` runs the seeders `DatabaseSeeder` calls that haven't run in this database yet, once each (acceptance FW-7), and remembers them in a new `seeders` table; `db:seed` and `migrate --seed` record what they run too, so nothing is seeded twice by accident. A seeder whose `run()` is still empty waits until it has content; one that fails is rolled back alone, reported with the command to retry, and tried again by the next migrate. Nothing is seeded outside development. The `seeders` table is reserved (a migration may not create it) and never appears in the schema drift report. Seeders written by `make:migration --seeder` / `make:model` skip a table that already has rows, so `db:seed` can run again safely (SKEL-1). A seeder that stops on an ORM error (a second `db:seed` meeting the unique e-mails it wrote before, a field that isn't fillable…) is a `SeederError` naming the seeder, with the ORM's message and how to fix it, and exits as a failure instead of "Unexpected error … report the bug"; nothing the run wrote is kept. New export from `@strutvane/framework/database`: `SeederError`.
- c95270b: `node strut migrate` generates the CRUD API (acceptance FW-4): every table with a model gets a `ResourceController` route set in the machine-owned `routes/resources.gen.ts` (with a `restore` route for soft-deleting tables), linked once into `routes/api.ts`, and each new resource is announced with the DX contract's line, using the app's real API prefix from `bootstrap/app.ts` (`registered: API /api/v1/customers · UI /customers · menu "Customers"`). The UI needs no file of its own: `@strutvane/ui` builds screens and the sidebar from the manifest, which lists every resource a `ResourceController` serves. Idempotent; the developer's files win: an own `<Model>Controller` replaces the generated one, `static readonly api = false` opts a model out, a removed link stays removed, and a hand-edited `resources.gen.ts` (its checksum line no longer matching) is never overwritten. A writable foreign key without its `belongsTo` is reported before the API would refuse to boot.
- 07723e0: Several databases at once (CONSISTENCY #132, RFC-0007). `DB_*` stays the default connection; extra connections are declared by name in `config/database.ts` (`connections: { pgsql: { driver: 'pgsql' }, reports: { driver: 'sqlite' } }`) and read their own `DB_<NAME>_*` keys. Use them with `db.connection('<name>')` (new in `@strutvane/framework/database`), a model's `connection: '<name>'` option, `Model.on('<name>')` for one query or save, and `--database=<name>` on `migrate`, `migrate:status`, `migrate:rollback`, `migrate:reset`, `migrate:refresh`, `migrate:fresh` and `db:seed`. Transactions are per connection. Every connection is checked and opened on first use, never at boot: an app whose `.env` lists every key empty still starts, and the first use fails with `database_not_configured` naming the key to set (also `unknown_connection`, `invalid_connection_name`, `invalid_database_config`, `secret_in_config`). New exports: `DatabaseManager`, `DatabaseManagerToken`, `connectionEnvPrefix` (root); `db`, `connectionNamed`, `runWithConnections`, `forgetConnection`, `isConnectionName`, `DEFAULT_CONNECTION`, `databaseEngineOf`, `DatabaseKeys` (`/database`); `useConnection(connection, name)` and `databaseSettings(env, root, keys)` take an optional name / key prefix.
- c887bca: ORM errors a request can cause are RFC 9457 problems with lowercase codes, never a 500 and never the ORM's message (acceptance FW-10). A duplicate unique value written anywhere (`Model.create()`, `save()`, the CRUD API) is a 422 `validation_failed` with a `unique` issue on the column on SQLite, PostgreSQL, MySQL and MariaDB (409 `conflict` when the engine doesn't name the index); a dangling foreign key is a 422 `not_found` issue on the column, and deleting a referenced row a 409 `record_in_use`. `ModelNotFoundError` → 404, `TenantRequiredError` → 403 `tenant_required`, `MassAssignmentError` → 422 `unknown_field`, `CastError` → 422 `invalid`, and an `OrmUsageError` a request value can cause (`unknown_column`, a bad page, page size, cursor, sort direction, operator or filter, too many `in` values, a search or sort that is too long, for example from a hand-written controller passing the query string to the ORM) → 400 `bad_request`, `invalid_tenant_id` → 400 `invalid_tenant_id` (both new codes, with catalog messages). New exports: `UniqueViolationError`, `ReferenceViolationError`.
- 1e3d634: Logging is built into the framework (ADR-0022; core train, CONSISTENCY #128). The pipeline of the former `@strutvane/logs` (ADR-0015: context, redaction, one-line serialisation, bounded priority queue, O_APPEND writer, per-process files, rotation, retention, stderr fallback, bounded shutdown flush) moved to `src/logging/` with its tests and benchmark budgets; the log viewer stays in `@strutvane/log-viewer`.
  
  - New subpath `@strutvane/framework/log`: the `Log` facade, `logger()`, `report()`, `defineLoggingConfig`, `LogManagerToken` and the file, format and reading helpers a log viewer needs.
  - `config/logging.ts` with the channels `single`, `daily`, `stack`, `stderr`, `stdout`, `slack`, `null`, `custom` and freely named ones; `.env` keys `LOG_CHANNEL` (`stack`), `LOG_STACK` (`daily`), `LOG_LEVEL` (`debug` in local, else `info`), `LOG_DAILY_DAYS` (14), `LOG_FORMAT` (`line`), `LOG_MAX_FILE_SIZE` (`100mb`), `LOG_PATH` (`storage/logs`), `LOG_SLACK_WEBHOOK_URL`, `LOG_DEPRECATIONS_CHANNEL` (`null`).
  - The application binds the log manager as its `Logger` (`LoggerToken`) and as `LogManagerToken`, opens a log scope per request, adds request id, user id and tenant id to every record, and drains the logs (bounded, 2 s) when it shuts down. **Behaviour change:** by default an app now writes `storage/logs/strutvane-YYYY-MM-DD.log` instead of JSON lines on stdout; set `LOG_CHANNEL=stderr` (and `LOG_FORMAT=json`) for containers.
  - The `Log` facade gains every RFC 5424 level (`emergency` … `debug`, with `trace`/`warn`/`fatal` as aliases), `log(level, …)`, `channel()`, `stack()`, `build()`, `withContext()`, `withoutContext()`, `shareContext()`, `sharedContext()`, `flushSharedContext()`, `deprecation()` and `manager()`. A plain `Logger` bound to `LoggerToken` in a test still receives every call.
  - New commands: `node strut log:tail` (`--level`, `--channel`, `--grep`, `--since`, `-n`, `--no-follow`), `log:list` and `log:clear [--days=N]`; they read the config without booting the app.
  - Stricter redaction everywhere: the secret patterns (JWTs, bearer tokens, URL credentials, webhook URLs, secret query parameters, `password=…` text, prefixed API keys, PEM keys, card numbers) moved to core (`core/logger/redact-patterns.ts`) and now also apply to core's fallback logger and to the error page's message text. Both log formats and the fallback logger escape bidirectional control characters (Trojan Source) as well as newlines, C0/C1 controls and U+2028/U+2029.
  - The SSRF guard also refuses the 6to4 relay anycast range `192.88.99.0/24`. The `slack` channel posts through the framework's `safeFetch` (https only, no redirects, one deadline including DNS).
  - Log directories (`LOG_PATH`, a channel's `path`, `Log.build`) may not climb out of the project root or be a filesystem root; `.env` mistakes fall back to `storage/logs` with a warning, config mistakes fail the boot.

## 0.2.0-next.2

### Minor Changes

- 54d23c0: Extension points for add-on packages: `app.env(name)` (the merged environment, readable in `register()`), `app.addMessages(...catalogs)` (package message catalogs at boot), `CacheDriverRegistryToken` (packages add cache drivers that `config/cache.ts` stores can use), and root exports of `allows`, `authorize`, `hasAdminRole`, `Policy`, `PolicyRegistry`/`PolicyRegistryToken` (with `registry.allows()`/`authorize()`, deny without a policy), `RateLimitStoreToken`, `UsedSignatureStoreToken`, `MemoryUsedSignatureStore` and `MemoryCacheStore`. `@strutvane/framework/testing` now exports `testClient` (classes as `AppTestClient`/`AppTestResponse`).
- 54d23c0: Storage in the v2 Application: `config/filesystems.ts` is read at boot (disks and default disk; a private `local` disk without it), so the `Storage` facade works, and every public disk is served under its `url` path (the skeleton's `/storage/...`): GET/HEAD only, safe keys (no traversal, no listing, no metadata files), only files stored as public, `nosniff`, a sandboxing CSP, active content as an attachment, ETag/304. New `node strut storage:link [--force]` links `public/storage` to the public disk.
  
  Security fix: active content stored with a parametrised or differently cased type (`text/html; charset=utf-8`, `Text/HTML`, any `+xml`) was served inline by signed links; `isActiveContent()` now normalises the type for both file servers.
- 54d23c0: Devkit: `createAppPatcher()` and `context.app` in installers add or remove a provider in `bootstrap/providers.ts` and a config file in `config/index.ts` (parsed, minimal edits, idempotent, reversible byte for byte). A file in an unfamiliar shape is never touched: the installer prints the lines to add by hand instead of failing.
- 54d23c0: Model lifecycle events and after-commit work (`@strutvane/framework/database`): `save()`, `delete()`, `forceDelete()` and `restore()` emit `<model>.created`, `.updated` (with the changed columns), `.deleted` (soft or not) and `.restored` on the app's event bus after the transaction commits (never for rolled-back work), with the tenant and actor; the payload is the model's `toJSON()`. `modelEventName()` gives the names. `afterCommit(fn)` / `Connection.afterCommit(fn)` run work after the outermost commit (at once outside a transaction, dropped on rollback).

### Patch Changes

- 54d23c0: Fixes found while writing the 0.2 docs:
  - `node strut start` and `dev` accept `--force-debug`, the flag the `debug_in_production` hint names.
  - A 415 for a JSON body or a CSP report said "Send the request body as {expected}."; it now names the media type.
  - `route:list` printed `throttle:60:1`; it now writes `throttle:60,1` like routes and `--security`.
  - Schema, migration and sandbox errors reached the CLI as "Unexpected error"; they keep their code, location and hint.
  - `make:model`, `make:factory` and `make:seeder` wrote 0.1 files in migration-first apps; they now write the skeleton's shapes (`Model('posts')`, the `create_posts_table` migration, `defineFactory`, `defineSeeder` registered between the markers, a deny-by-default policy). Field specs are refused there: columns belong in the migration.
  - `app.previous_keys: env.optional('APP_PREVIOUS_KEYS')` (or an optional `APP_KEY`) left unset was read as the text "undefined" and refused boot.

## 0.2.0-next.1

### Patch Changes

- 2cd9d0b: Models now work inside an `Application`'s requests and commands. In 0.2.0-next.0 the v2 `Application` opened no database connection, so ORM models could query from `node strut` commands (seeders) but not from a controller or route. Booting the app now hands the ORM `.strutvane/schema.json` and the tenancy switch (`config/tenancy.ts`) and binds `DatabaseConnectionToken` (exported from `@strutvane/framework`): the default connection from `config/database.ts` over `DB_*`, opened lazily by the first query (requests that never query, such as `/up`, never need the database) and closed on `app.shutdown()`. Each app's requests and commands use that app's own connection; with tenancy on, the request's tenant (from an `http.onRequest` hook) scopes every model query. `APP_ENV=testing` uses `database.test_database` when set. Bind `DatabaseConnectionToken` before boot to use another connection. New in `@strutvane/framework/database`: `openDatabaseLazily(settings)` and `runWithConnection(resolve, work)`.
- 8e88e94: The framework's `strutvane.compat` now accepts its own 0.2 release train (`^0.2.0-next.0`). In 0.2.0-next.0 it still said `^0.1.0-next.0`, so the 0.2 CLI refused the framework's own `migrate`, `db:seed`, `sync`, `start` and `dev` commands in a 0.2 app. The CLI also never refuses the package it ships in at its own version, and the advice it gives plugin authors without a range (`node strut doctor`, the `missing_compat` hint) now names the running CLI's train instead of a fixed `^0.1.0`. A test fails whenever the range stops accepting the package's version, so the next version bump can't repeat this.
- e937372: `ConfigOf` and `RoutesOf` are now exported from `@strutvane/framework`, so an app can write the typed-registry block the docs describe (`interface RouteRegistry extends RoutesOf<[typeof web, typeof api]> {}`, `interface ConfigRegistry extends ConfigOf<typeof config> {}`) importing only from the package. In 0.2.0-next.0 they existed but were not exported.
- 9f4c0aa: Projects reached through a symlink or junction (for example any temp folder on macOS, where `/var` links to `/private/var`) now work like projects reached by their real path. `node strut migrate --seed` and `db:seed` find and name every seeder, and policy boot errors name the file inside the app. The project root is now resolved to its real path once, before anything else runs. Symlink protections are unchanged: a link inside the project that points outside it is still refused.
- 2ec0b7a: The migration replay sandbox's timeout can now be raised: `--replay-timeout=30s` on `migrate`, `migrate:status`, `migrate:rollback`/`reset`/`refresh`/`fresh`, `db:seed` and `sync`, or `DB_MIGRATION_REPLAY_TIMEOUT=30s` in `.env` (the flag wins). The default stays 10 s; values must be from 1 s to 10 min (`30000`, `30s`, `2min`) and anything else is refused naming the flag or key. `replayInSandbox(dir, { timeoutMs })` checks the same bounds, and the timeout error now says how to allow more time.
- 5bbd00a: `.strutvane/resources.json` no longer exposes framework or identity tables and takes mass assignment from the models. In 0.2.0-next.0 tables such as `sessions`, `cache`, `cache_locks` and `password_reset_tokens` became sidebar resources unless their migration said `{ internal: true }`, and `fillable` came from the migration, so `users.email_verified_at` was fillable although `User` allows only `name` and `email`.
  
  - Every table on `INTERNAL_TABLES` (the list the resource controller already refuses, security review F-01) is now listed under `internal` instead of `resources`, together with `{ internal: true }` tables, and relations to them are left out. This includes `users` and `teams`: they get no auto CRUD or sidebar entry (`@strutvane/auth` provides the users screen).
  - `sync` and `migrate` read `fillable`, `hidden` and `allowSensitive` from `app/models` without running them. A field is fillable only when the table's model lists it, and a model with no `fillable` makes nothing fillable. Secrets, hidden columns and privilege-like names (`is_*`, `*_at`, `role`…) need `allowSensitive` too. Without a model, only plain columns are fillable. Model options that aren't literal string arrays produce a warning and nothing fillable (fail closed).
  - `primaryKey` is the table's real primary key (`t.uuid('code').primary()` gives `code`), not always `id`.
- bcd30a5: `createTestApp()` from `@strutvane/framework/testing` accepts a `clock` option. Pass a `createTestClock()` to test anything time-based, such as idempotency TTLs or expiry, by moving time yourself. Tests then neither wait nor fail on a slow machine.

## 0.2.0-next.0

### Minor Changes

- 9fbd206: The v2 application core (Laravel's flow): `Application.configure({ basePath }).withRouting().withMiddleware().withExceptions().withCommands().create()` in `bootstrap/app.ts`, routing (`Route`, `defineRoutes`, resources, signed URLs, a typed callable `route()`), the HTTP kernel with middleware and protections, form requests, the exception handler and dev error page, the security kit (keyring with `APP_PREVIOUS_KEYS`, one URL signer, AES-GCM, SSRF-safe `HttpClient`, CORS, CSP nonces), maintenance mode, the cache (`memory`, `file`) and session stores, facades on the new `@strutvane/framework/facades` subpath, and the app commands (`optimize`, `config:cache`, `route:cache`, `event:cache`, `route:list --security`, `key:rotate`, `env:encrypt`/`env:decrypt`, `down`/`up`, `cache:clear`, `session:flush`, `security:check`, `make:command`/`make:rule`/`make:observer`).
  
  `node strut start`/`dev` serve `bootstrap/app.ts` (booted before the port opens); the Node adapter passes the socket peer and `waitUntil`; `trustProxy` accepts a list of proxy addresses or CIDR ranges; HSTS is sent in production only; `node strut list` is the listing command (`help` is an alias); every message says `node strut`.
  
  **Breaking (pre-1.0, CONSISTENCY #123):** every error code is now lowercase `snake_case` (`NOT_FOUND` → `not_found`, `VALIDATION_FAILED` → `validation_failed`, CLI and devkit codes alike). The old names keep working through 0.2 with a `DeprecationWarning`; `LEGACY_ERROR_CODES` lists every rename. Validation issues gain a `field` member with the dotted path (CONSISTENCY #69).
- 2943aaa: The v2 data layer: migration-first schema and Strutvane's own ORM (blueprint §2.3, §2.4, §4).
  
  **Migrations are the source of truth.** `database/migrations/*.ts` use Laravel's Schema builder
  from the new `@strutvane/framework/schema` entry (`schema.create('posts', (t) => { … })`, with
  `.secret()`, `.hidden()`, `t.tenant()`, `{ global: true }`, `{ internal: true }`, UUIDv7 keys and
  tenant-safe composite keys). They are replayed offline, in a sandboxed child process (no secrets,
  no network, a timeout, symlinks refused), into `.strutvane/types/models.d.ts`,
  `.strutvane/resources.json`, `.strutvane/schema.json` and per-engine SQL.
  
  **The ORM** (`@strutvane/framework/database`): `class Post extends Model('posts', { fillable })`,
  a typed query builder, relations, casts, scopes, soft deletes, slugs, pagination, transactions
  with savepoints, the tenant scope, and `wherePolicy()` for ADR-0008 policy filters. It runs on
  MySQL 8.4+ (the default), MariaDB, PostgreSQL (node-postgres or PGlite) and SQLite (`node:sqlite`).
  PostgreSQL tables with `t.tenant()` get ADR-0007 row-level security from their migration.
  
  **Commands** for migration-first projects: `migrate` (`--pretend`, `--step`, `--seed`, `--force`,
  `--isolated`), `migrate:status`, `migrate:rollback`, `migrate:reset`, `migrate:refresh`,
  `migrate:fresh`, `db:seed` (`--class`, `--tenant`, `--force`), `sync`, and `make:migration`
  (writes the model; `--seeder` adds the seeder and factory). Production needs `--force`.
  `defineSeeder({ after, run })` and `defineFactory(Model, ({ faker, sequence }) => …)` are new.
  
  **Configuration:** `DB_CONNECTION` = `mysql` | `mariadb` | `pgsql` (`postgres` accepted) |
  `sqlite`, plus `DB_URL`, `DB_SOCKET`, `DB_SSLMODE` and `DB_SSL_CA`. `mysql2` is a new optional
  peer dependency.
  
  **Upgrading from 0.1 (breaking, pre-1.0):**
  - v1 (`defineModel`) projects keep working: the commands detect them and run the v1 path.
  - Drizzle-based planning (`planMigration`, `compilePg`, `compileSqlite`, `writeMigration`,
    `migrateProject`, …) is deprecated and will be removed in 0.3. Move models' columns into
    migrations, then use `node strut migrate`.
  - `defineSeeder({ run })` (object form) now receives the migration-first context
    (`{ db, env, tenantId, faker, call }`); the string form keeps the v1 context.
  - Tenancy in the ORM is off unless enabled (`config/tenancy.ts`), and a `t.tenant()` table is
    refused while it is off.
  - New error codes are lowercase `snake_case`; existing v1 codes are unchanged in this release.

### Patch Changes

- c762578: Security hardening of the v2 data layer (migration replay sandbox and ORM).
  
  **Replay sandbox.** The static gate and the child process now resolve relative imports with one
  shared function that accepts only plain `./`/`../` paths ending in `.ts`. The child loads only
  the files the gate approved, pinned by SHA-256 and always as ES modules. It checks its own
  confinement before running anything, empties its global scope to an allowlist, freezes what is
  left, and runs with frozen intrinsics, a heap cap and no addons. Text from a failing migration is
  stripped of control characters before it is shown.
  
  What may break a migrations folder:
  - A `package.json` or `node_modules` inside `database/migrations` is refused.
  - `module`, `exports`, `__dirname`, `__filename`, `import x = require()` and `export =` are refused.
  - Column sizes are bounded: length 1–65,535, precision 1–65, scale up to the precision.
  - One migration may record at most 1,000 operations.
  
  **ORM.** Columns that the migration marks `.hidden()` or `.secret()`, and columns named like secrets,
  are hidden from every model without listing them in `hidden`. The secret names are `password`,
  `*_token`, `*_secret`, `api_key`, `private_key`, `*_access_key`, `recovery_codes` and the like, and
  they are now shared with the type and metadata generators. A hidden column is never included in:
  - `toJSON()`
  - `util.inspect`
  - request filters, sorts and searches
  - `cursorPaginate()` sort keys (refused with `cursor_hidden_column`)
  - "did you mean" hints
  
  A secret column in `fillable` must also be listed in `allowSensitive`, otherwise it is refused with
  `secret_fillable`. The conditions a relation, `whereHas`, an eager load or a cursor adds can no
  longer be OR-ed away by `orWhere`. Request text for contains/startsWith is capped at 200
  characters, and `sort()` takes at most 8 columns. `SqlFragment.trusted` is gone: fragments come
  only from the `sql` tag, and every identifier is checked again when the SQL is rendered.

## 0.1.0-next.1

### Minor Changes

- 67346c9: Custom route handlers get the app's services: `repository(model)`, `scope`, `scopeFor(model, action)` (tenant plus policy filter), `authorize(permission, record?)`, `storage`, `app` and `multipart(limits)` (temp files always cleaned up), plus a per-route `bodyLimit`. The project runtime reads `config/filesystems.ts`, signs temporary links with `APP_KEY` and serves them at `/storage/<disk>`, and `sv start` serves the built UI from `dist/web` (`createHttpApp({ staticFiles })`).
- b82c67b: The CLI now identifies as `@strutvane/framework` (B6): `sv about`, `sv help` sources, generated headers and project detection (a package.json that lists `@strutvane/framework` is a project; `@strutvane/cli` still counts for older apps). `sv doctor` checks that the framework is a dependency, gives the install command for the project's own package manager, and fails when `@strutvane/core`, `contracts`, `devkit`, `cli` or the `strutvane` launcher is declared or installed next to it (two kernels, duplicate bins), with the command that removes them. Node.js 24.3 or newer is required (`engines` and `sv doctor`).
- 1e34ef1: Gate package migrations (they run as the database owner): `ctx.packageMigrations()` returns the migration folders of packages that are direct dependencies with a contributor name, enabled by a value import in `strutvane.config.ts`, compatible (`strutvane.compat` required for third-party packages, exit 7), and whose folder resolves inside the package in `node_modules` (`UNSAFE_CONTRIBUTION`). `sv migrate` (from `@strutvane/framework`) applies only those. `sv doctor` warns about dependencies whose migrations are ignored and fails on an enabled package that fails the gate.
- 0d9dbbf: CSRF protection is on by default. Every POST, PUT, PATCH or DELETE that carries the session cookie must come from the app's own pages (`Sec-Fetch-Site: same-origin`, an exact `Origin`, or a token in `X-XSRF-TOKEN`, `X-CSRF-TOKEN` or a form's `_token`), otherwise it gets a 419 problem with code `csrf_token_mismatch`. This covers the CRUD routes (restore included), custom routes with or without a body, and routes a request hook answers. The framework sets an `XSRF-TOKEN` cookie for front-end code, kept in step with the session. Bearer-token requests without the session cookie are not checked. The session cookie's name has one source, `config/session.ts` `cookie` (default `strutvane_session`, `__Host-` added on https), published as `SessionCookieToken`; callback paths a third party posts to go in `config/session.ts` `csrf.except`. Error codes may now be `snake_case`.
- fa7cfed: `sv db:seed --tenant <id>` seeds a tenancy app: seeders get `scope` (`{ tenantId }`) and `tenantId`, and `create(factory, count)` uses the run's scope by default. Without the flag, a tenant-scoped model now fails with a validation error that names `--tenant` instead of `TENANT_REQUIRED`; a malformed id is refused before anything runs. `sv make:seeder` generates `async ({ create, scope }) => { await create(Factory, n, scope) }`.
- bfefa42: `sv dev` serves the API and the web UI on one port: it mounts the project's own Vite (resolved from the project's `node_modules`, so the framework has no Vite dependency) in middleware mode, with HMR over the same server, for `GET`/`HEAD` requests the API did not answer outside the API base path and framework paths. Without a `vite.config.*` or an installed `vite`, it serves the API only and says so. New building blocks: `createHttpApp({ uiFallthrough })`, `serve({ prepare, fallback })`, `startServer({ vite })`, and one shared rule for the paths the UI may answer (also used for `dist/web` in `sv start`). `sv build` finds any `vite.config.*` and the project's Vite the same way.
- e2e8f26: `GET /docs` serves a readable page for the OpenAPI document, next to `/openapi.json` and under the same visibility rule (public in `APP_ENV=local` or when `openapi: 'public'`, identified callers elsewhere, absent with `openapi: false` / `API_DOCS=false`). It is server-rendered with no scripts, a CSP that allows only inline styles, and every document value escaped.
- 151fd11: Safer defaults across the API, runtime and storage:
  
  - Hidden fields are never writable and cannot be filterable, sortable or searchable; hidden and sensitive field keys are registered for log redaction at boot (core `registerSensitiveKeys`).
  - Creates and updates are checked against the actor's policy filter after the write, in the same transaction (`Scope.check`); record-level `can()` for updates sees the resulting row; `resource.beforeQuery` results are combined with the policy filter; `belongsTo` references must be visible to the actor (`Scope.references`).
  - List cost limits: offset pages up to `MAX_OFFSET` rows deep, totals only with `allowTotal: true`, `pageSize.max` applied to `POST /query`, deduplicated and capped includes, and a default 5 s Postgres `statement_timeout`.
  - Client filters reject `$actor` references and malformed nodes (422 `invalid_filter`); custom route `json()` requires a JSON content type.
  - The manifest lists only resources the caller can use; `/openapi.json` is for identified callers outside local development (`openapi` option).
  - HTTP hook payload types and names now come from `@strutvane/contracts` (re-exported); `http.onRequest` receives `clientAddress`. New `trustProxy` and `publicUrl` options (HSTS behind a TLS-terminating proxy; forwarded headers and `X-Request-Id` only from trusted proxies) and a `Permissions-Policy` header.
  - `serve` aborts `request.signal` on disconnect, cancels response bodies, honours backpressure and does not stream `HEAD` bodies; handlers receive `{ incoming, clientAddress }` as a second argument.
  - Uploads: a total deadline (`totalTimeoutMs`), the idle timer reset by every byte, prototype-free field maps, stricter active-content detection, and wildcards that never match active content. Storage keys are lowercase without trailing dots or device names; `storage.forTenant()` and `store(…, { tenantId })` scope keys per tenant. Signed URLs use an HKDF subkey; `serveSignedFile` and `createHttpApp({ signedFiles })` serve them.
  - `tenancyAudit()` also checks table ownership, view `security_invoker`, `SECURITY DEFINER` functions and the tenant expression of restrictive policies.
- 3be28e6: Resource hook contexts gain `repositoryFor(model)`, `scope` (the request tenant) and `app`, so a hook can update another model (invoice totals from its lines) or clean up stored files.
- 9516e2a: `Idempotency-Key` is honoured on POST and DELETE: CRUD create, delete and restore, and custom routes. A retry with the same key and body gets the first response replayed (`Idempotent-Replayed: true`, with only `content-type` and `location` restored) instead of running the action twice; the same key with a different body, method or path is a 422 `idempotency_key_reused`; a duplicate while the first is still running is a 409 `idempotency_in_progress`; a malformed key is a 400 `idempotency_key_invalid`. Keys are scoped to the caller and tenant. 5xx answers are not stored, so the retry runs for real. The in-memory store keeps at most 10,000 keys for 24 h (`createHttpApp({ idempotency: { ttlMs, maxEntries } })`); bind `IdempotencyStoreToken` for a shared store in a cluster.
- c40be97: `sv migrate` (and `migrate:status`) also apply migrations shipped by packages: a package declares `"strutvane": { "migrations": "./migrations" }` and ships `<folder>/<dialect>/*.sql`, applied and drift-checked like the app's own files (`readPackageMigrations`, `MigrateProjectOptions.packageMigrations`).
  
  Security: these run as the database owner, so the framework never scans `node_modules`. It reads only the folders the CLI vetted (`ctx.packageMigrations()`: enabled in `strutvane.config.ts`, direct dependency, contributor name, compat, real path inside the package), and each dialect folder and file must resolve inside its package. Without that list nothing runs (fail closed). `migrate --pretend` lists package migrations with their package, `migrate:status` has a Source column, and `Applied …` lines name the package.
  
  Pre-release caveat: an app created before this release may have committed `database/migrations/*_auth_identity.sql` (written by the old `sv auth:migration`). On a fresh database, delete that file: `@strutvane/auth` now ships the same tables as a package migration. On a database where it was already applied, keep it (deleting an applied migration is reported as drift); the package migration is idempotent (`CREATE TABLE IF NOT EXISTS`) and records itself under its own name.
- cdbfc5a: Add the `resource.beforeWrite` hook (create and update, before the database) and a `type` (permission prefix) on `resource.serialize` payloads, so a permission package can enforce field-level read and write rules. A Strutvane error thrown by a hook handler now keeps its status instead of becoming a 500.
- 2451dda: Seeding: `related('Model')` in a factory now reuses an existing parent in the same tenant (spreading children over the first 100 in turn) and creates one only when none exists; `related('Model', { create: true })` keeps the old always-create behaviour. `sv db:seed` warns, naming the files and the fix, when `DatabaseSeeder` ran no other seeder while other seeder files exist. The documented seeder shape is `defineSeeder('Name', async ({ call, create }) => …)`.
- 1391b8b: A Host allowlist now guards every request in every environment, local development included. `localhost`, `127.0.0.1`, `[::1]` and the `APP_URL` host are always allowed, plus `config/app.ts` `trustedHosts` (exact names or `*.example.com`); any other `Host` (or, behind a trusted proxy, `X-Forwarded-Host`) gets a 400 problem with code `untrusted_host` before any hook or route runs. This stops DNS rebinding of the dev API and dev UI and host-header poisoning in production. If you reach a dev server by a LAN address or another name, add it to `trustedHosts`.
- faa08a8: `policySchema(Model)` is typed per field (`PolicySchemaOf<M>`), so policy rules over framework models type-check instead of failing with "possibly undefined" columns; field builders carry their kind as a phantom type. Custom route `params` are typed from the path (`RouteParams<P>`), and route handlers get `where(model, filter)` to bind server-written filters for repository calls.
- 6b9bf82: Write hooks run in two stages. The new `onWrite(change, ctx)` resource hook and the `resource.onWrite` hook run inside the write's transaction (with `ctx.db`, and repositories bound to it): a failure rolls the write back and answers with that error, which is where audit records belong. After the commit, `after*` hooks, the new `afterCommit(change, ctx)` hook, `resource.afterCommit` handlers and the domain event run; a failure there is logged and no longer turns the response into a 500 for a write that succeeded. Repository writes accept `{ onWrite(record, tx) }` for the same guarantee in custom code.

### Patch Changes

- 67346c9: `serve` no longer adapts request bodies with `Readable.toWeb`: a body the app stops reading (a body limit, an upload aborted by the multipart parser) is drained up to 1 MiB so the client receives the 413/422 problem instead of a connection reset, and it can no longer raise an uncaught "Controller is already closed" error.
- 725f202: `APP_ENV` is trimmed and lowercased everywhere (an empty value counts as unset), matching the CLI. Contributed commands use the value the CLI resolved (`ctx.appEnv`, else `ctx.services.env.APP_ENV`) instead of re-reading `.env`; `loadProject(root, { appEnv })` applies it before config loads.
- 7145484: Custom routes' `scopeFor` now builds the row filter exactly as the CRUD routes do: `resource.beforeQuery` hooks narrow it, and a policy that cannot be bound (an unknown field, a missing actor attribute) is a 500 instead of a 422 that named the policy's fields.
- 0fcce96: Includes follow field-level read rules: when the PermissionProvider implements `filterableFields`, an include is refused (`include_not_allowed`) unless the actor may read its link field (the `belongsTo` field, or the target's foreign key for a `hasMany` relation), on list, show and `POST /query`.
- 1d55a1a: `serve` appends the request path to the bind or public origin instead of resolving it as a relative URL, so no request target can change the origin the app sees in `request.url`.
- f1322fc: Create and update validation now accepts only values every engine can store: 64-bit range for `bigInteger`, years 0001-9999 (after converting to UTC) for `date` and `datetime`, and no U+0000 inside `json` values. Such values used to pass validation and fail on write as a 500; they are now a 422 on the field, and the same dates as filter operands are a 422 too.
- 09dae50: `tenancyAudit` now requires a tenant table's restrictive policy to be exactly the tenant comparison in both `USING` and `WITH CHECK`; a policy that mentions the tenant setting but ORs anything else in is reported as `tenant-policy-mismatch`.
- 2c33066: `PATCH /<resource>/:id` checks that the caller may update some rows before it reads and validates the body, so an anonymous or unauthorized caller gets 401/403 instead of field-level validation issues describing the schema.
- 671eb76: `bootProject()` (used by `sv start`, `sv dev` and `startServer()`) shuts the app down again when a provider fails to boot, so the providers that had already booted release their connections, pools and timers instead of keeping the process alive after the error. Booting is also bounded: a provider whose `boot()` never settles fails with `BootTimeoutError` after `bootTimeoutMs` (default `DEFAULT_BOOT_TIMEOUT_MS`, 30 s) instead of hanging `sv start` forever.
- c17dee8: `sv start` and `sv dev` now check the settings the framework reads before booting, and a malformed one stops the boot with exit 3 and an "Invalid environment" message naming the key, instead of booting with a broken value or exiting 1 with a driver error: `APP_TIMEZONE` (an IANA zone), `APP_LOCALE` (a language tag), `API_PREFIX` (a path starting with `/`), `CORS_ORIGINS` (exact origins, no `*` or paths), `TRUST_PROXY` (0–32; empty is refused), `APP_URL` (an http(s) URL) and `DB_DATABASE` (a SQLite file whose folder exists, not a folder). Every problem is listed at once and values are never printed.
- 4dd004d: The `bin` entries in package.json no longer start with `./`, so npm publishes them as written instead of reporting them as auto-corrected.
- a33bdac: `sv dev` and `sv build` handle a child process that cannot start (a missing working directory, descriptor or process exhaustion): it counts as exit code 1 instead of crashing the CLI with an uncaught `error` event or waiting forever for an `exit` that never comes. `sv dev` also removes its Ctrl+C/SIGTERM forwarding listeners once the child is gone. Both use the new `runChild()` helper.
- c627885: Safer defaults across the CLI:
  
  - Project detection matches the launcher: a project is a folder whose package.json lists `@strutvane/cli` or that contains `strutvane.config.ts`, never a drive root, the temp folder or a folder above home, and on POSIX one owned by the current user.
  - `APP_ENV` is resolved as the runtime does (process environment, then `.env.<name>` with `--env`, then `.env`; empty means unset; trimmed and case-insensitive). Destructive commands run without confirmation only in `local`, `test`, `testing` or `development`; otherwise they need `--force --i-understand`. Commands receive the resolved value as `ctx.appEnv` and can call `ctx.guardDestructive()`; `--env <name>` now loads `.env.<name>` for the command.
  - Destructive commands must be typed in full (no prefix matching).
  - `key:generate --force` is guarded the same way when it replaces a key, and replaces every `APP_KEY` line.
  - `env:check` and `doctor` report malformed env lines and invalid keys by file and line number only.
  - On Windows, programs are resolved from PATH (never the working directory) and child processes get `NoDefaultCurrentDirectoryInExePath=1`.
  - Generator inputs are validated against the field catalogue (types, modifiers and argument formats), and numbers are re-checked when templates render.
  - The field parser only accepts the catalogue's own entries, and `make:*` refuses names that would create Windows device file names.
  - Plugins outside `@strutvane/` must declare `strutvane.compat`; manifest text is printed without control characters.
  - `registry:build` refuses to write through a symbolic link or junction at `.strutvane`.
- a636a6e: `sv add <package>` installs Strutvane packages from the CLI's own release channel (`@strutvane/auth@next` while the CLI is a `next` prerelease; the bare name for a stable CLI), because before 1.0 a bare name resolves the npm name placeholder. Third-party plugins are still installed by their bare name. The `doctor` hint for a missing `@strutvane/cli` names the same channel.
- e556278: The package-migration gate now reads which packages `strutvane.config.ts` enables by parsing its imports. An import inside a block comment or a string, or one that imports only types, no longer enables a package's migrations, and a config file that does not parse enables none.
- dacb840: An invalid app environment is reported as a configuration error instead of an unexpected one. When a command (built-in or contributed) fails with core's `EnvValidationError`, also when it arrives as the `cause` of another error, the CLI lists each problem by variable name, prints how to fix the `.env` file, and exits with code 3 (validation). The error code in the `--json` envelope is `ENV_INVALID`. The error is matched by its `name` and `problems` list, so a contributed command that bundles its own copy of core is classified the same way.
- 1293d04: A contributed command whose exact name is also an abbreviation of a built-in (for example a plugin's `make:mod` next to the built-in `make:model`) now runs, instead of the built-in. An abbreviation that fits both is reported as ambiguous.
- 2e957fe: Field specs accept square brackets wherever they accept parentheses: `name:string[120]:required`, `amount:decimal[12,2]:min[0]`, `status:enum[draft,paid]:default[draft]`, `customer:belongsTo[Customer]`. Both spellings mean the same. On Windows, PowerShell runs `corepack pnpm sv`, `pnpm sv` and `npx` through `.cmd` shims, where parentheses in an argument fail with "… was unexpected at this time" before the CLI starts; brackets and commas pass through unchanged. Inside brackets, quote text with single quotes (`"due:date:label['Due date']"`), because PowerShell 5.1 drops double quotes inside an argument. `sv help make:model` shows the bracket form first on Windows, and `formatFieldSpec(field, { brackets: true })` prints it.
- dad6777: `sv key:generate --force` now replaces an `APP_KEY` on the first line of a `.env` saved with a byte-order mark. Before, it reported success and left the old key in place.
- c627885: Project detection is stricter: the launcher delegates only to a folder whose package.json lists `@strutvane/cli` or that contains `strutvane.config.ts`, never to a drive or file-system root, the OS temp folder or a folder above the home directory, and (on POSIX) only to folders owned by the current user. `--version`, `help`, `new` and `create` are always answered by the launcher itself. `npx` now runs as `node npx-cli.js` without a shell when available; the Windows fallback resolves `npx.cmd` from PATH only and child processes get `NoDefaultCurrentDirectoryInExePath=1`. Text read from manifests is printed without control characters, and an invalid `STRUTVANE_CREATE_COMMAND` is reported instead of crashing.
- a636a6e: `strutvane new` and `strutvane create` run `create-strutvane` from the launcher's own release channel: a `0.1.0-next.N` launcher runs `create-strutvane@next`, a stable launcher `create-strutvane@latest`. Previously `@latest` was always used, which before 1.0 resolves only the npm name placeholder and fails with "could not determine executable to run". The channel is the prerelease id, derived as the release workflow derives the dist-tag; anything that is not strict semver or not a plain lowercase id falls back to `latest`. `help` and the "needs a Strutvane project" message name the same channel (`pnpm add -D @strutvane/cli@next`), and `doctor --global` never passes a version that is not strict semver to npx.
- f8cc305: When `sv dev` or `sv start` cannot bind its address (the port is taken, a privileged port, an interface the machine does not have), the CLI now reports a configuration error that names the host and port and how to change them (`APP_PORT` in `.env`, or `--port`), with exit code 3, instead of "Unexpected error … report the bug".
- 7840aa2: `make:policy` templates use the role names of `config/auth.ts` (docs/07 §2.7): `admin`, `member`, `viewer`, and `owner` for a tenant's creator. Readers now include `viewer`; the `owner` template limits own-record rules to `member`; the `tenant-admin` template grants writes to `admin` and `owner` with `scope: 'tenant'` instead of a `tenant-admin` role no app defines. Long rules are printed the way Biome formats them.
- 1e34ef1: The "No Strutvane project found" hint also names the ownership rule: on Linux and macOS the project folder must be owned by the user running the command (a root-owned folder in a container used to fail with no clue why).
- 2e957fe: `make:model` (and `make:seeder <Name> --model <Model>`) register the new seeder in `database/seeders/database.seeder.ts`, the only seeder `sv db:seed` runs, so seeded models get rows. The command adds the import (in Biome's import order) and `await call(XSeeder)`, and gives the callback a `({ call })` parameter. Calls are ordered so a model's parents are seeded before it; a parent that has no registered seeder yet is named in a warning. Running it again changes nothing. A missing file is created in the shape `create-strutvane` generates, and the starter's older `defineSeeder({ async run() {…} })` file is updated to that shape. Any other content is left as it is, and the lines to add are printed instead. `--dry-run`/`--diff` include the change, `--no-seeder` skips it, and `--json` reports it as `seederRegistration`.
- 054f0f5: `registry:watch` runs one catch-up rebuild shortly after it starts, so a change made while the native file watchers are still starting (notably on macOS) is no longer missed.
- 102c407: `sv registry:watch` no longer hangs after a failed start. When the first build failed (for example because `.strutvane` is a link), the error was reported but the file watchers it had already opened kept the process alive; they are now closed before the error is thrown.
- cd2ce27: The container no longer creates a singleton (or scoped instance) in a container that was already disposed. A request scope still running during shutdown used to recreate app-wide services such as a database pool whose cleanup never ran, which could keep the process alive; it now gets a `DISPOSED` error.
- a942a61: `defineEnv` errors never show a variable's value, even when the validator quotes the received input in its message (some Standard Schema validators and custom messages do). The value is replaced with `[REDACTED]`; values shorter than four characters are left as they are.
- 5f2be24: The logger keeps fields whose key is `__proto__` (common in parsed JSON) instead of silently dropping them from the log line, and still redacts sensitive keys inside them.
- c5b009b: Message lookups and placeholders only use a catalog's or the caller's own entries. A message key or placeholder named like a built-in object member (`constructor`, `toString`, `__proto__`) is now reported as missing instead of resolving to a JavaScript function and printing its source.
- 4ab32e2: `toProblem` no longer degrades a validation problem to a 500 when an issue path is named after an `Object.prototype` member (`__proto__`, `constructor`, `toString`, a client-sent unknown field): `fieldErrors` is built from own properties only and labels are read with own-key checks.
- f2cf40a: The default logger redacts more sensitive keys (`passphrase`, `salt`, `jwt`, `bearer`, `session`, `accessKey`, `signingKey`, `encryptionKey`, `totp`, `mfa`, `recoveryCode`, `backupCode`, `cardNumber`, `cvv`, `iban` and others), and short words such as `pin`, `ssn` and `otp` now match as whole words only. New exports: `DEFAULT_SENSITIVE_WORDS`, `normalizeSensitiveKey`, `registerSensitiveKeys` (add keys at runtime for every logger in the process) and the `SensitiveKeyMatcherOptions` type for `sensitiveKeyMatcher`.
- 96f78a0: `POST /<resource>` answers an anonymous caller who may not create with a plain 401 before reading or validating the body, so validation issues no longer describe the model's fields to someone who may not use it. Authenticated callers are still validated first and then authorized with the input.
- 493db6e: Generators and installers on Windows ride out files that another process holds open (antivirus scanners, indexers, editors), for up to about 3 s instead of 0.3 s, before a change is rolled back. `make:model --force` over a file that a scanner had just opened used to fail with `TRANSACTION_ABORTED` (EPERM on rename). Each wait is capped at 500 ms, so a file that stays locked still fails the change instead of hanging the command.
- 65a3ced: Values written to `.env` files now read back unchanged with the runtime loader. A value containing `"` or `\` is single-quoted (taken literally) instead of escaped, because Node's `.env` parser does not understand those escapes. A value that no quoting style can carry unchanged (one with both `'` and `"`, or a control character) is refused with `INVALID_ENV_VALUE` instead of being written in a form the app would read differently. The CLI's `.env` checks also read values containing U+2028 or U+2029.
- 53a050f: Path checks now follow dangling symbolic links to their target, so a link that points at a protected location (such as a file under `.git/` that doesn't exist yet) is refused like any other protected path. Link loops are refused instead of hanging.
- 147bcf9: Harden file safety in transactions, recovery, previews and env handling.
  
  - Paths under `.git/`, `node_modules/` and `.strutvane/staging/` (at any depth) are refused with `INVALID_PATH`, including through letter case, Windows aliases and links. The rest of `.strutvane/` stays writable.
  - Transaction recovery validates every journal before changing anything, only restores project files plus `.strutvane/lock.json` and `.strutvane/base/**`, only replaces or unlinks single regular files, and refuses journals owned by another user. New `planRecovery()` lists the affected paths; `recoverTransactions({ confirmed })` recovers exactly that plan.
  - File permissions are preserved when a file is replaced. New `.env`/`.env.*` files, backups and journals are created owner-only, staging folders are owner-only, and a linked `.strutvane` or `.strutvane/staging` folder is refused.
  - Diffs redact the values of `.env`/`.env.*` files (except `.env.example`) by default; `StagedFs.diff({ revealSecrets: true })` opts out.
  - `looksSecret(key, value?)` recognises more secret-looking names (`*_PASS`, `*_PWD`, `*_DSN`, `SALT`, `SIGNING`, `ACCESS_KEY`, …) and URLs with embedded credentials, which therefore never reach `.env.example`.
  - `DevkitIo` gains two required methods, `removeFile` and `inspect`, and `writeText` accepts an optional `{ mode, dirMode }`. Custom implementations that spread `nodeIo` keep working; others must add the two methods.
- 2621960: Devkit creates folders (`mkdir -p` before writing or renaming a file) with the same bounded Windows retry as renames. A filter driver briefly refusing to create a parent folder made Node report ENOENT for the new folder and rolled the whole change back.
- e2cab6c: File transactions are sturdier on Windows. Renames and deletes retry briefly while another program (an antivirus scanner, an indexer, an editor) holds the file, instead of rolling the whole change back. The transaction journal is now deleted before the rest of the staging folder, so a failure to clean up after a successful change can no longer leave a journal that would make `sv recover` undo it.
- bb77acb: Factory definitions and overrides (`defineFactory`, `create`, `createMany`, `attributes`) accept every column of the model, `readOnly` and `hidden` ones included, typed per field (`FactoryAttributes<M>`), so tests and seeders no longer need casts. `readOnly` is an API rule for clients; system columns (`id`, timestamps, `deletedAt`) stay out.
- 11ebc11: List queries honour `PermissionProvider.filterableFields` when the provider implements it: filters, sorts and `POST /query` accept only the returned fields (422 otherwise), and search skips searchable fields outside the set. Providers without the method behave as before. New helper: `narrowQueryFields`, plus `ListOptions.allowedFields` on the repository.
- 8dcf1b4: Graceful shutdown for `sv start` and `startServer()`:
  - `stopOnSignals()` also stops on the IPC message `'shutdown'` (`SHUTDOWN_MESSAGE`, the PM2 convention) when the process has an IPC channel. On Windows an external SIGTERM kills the process without running any handler, so this is how a process manager or `sv` asks for a drain there (ADR-0015).
  - It resolves with the reason (`'SIGINT' | 'SIGTERM' | 'shutdown-message'`), and `sv start` exits with 143 after a SIGTERM (it used to exit 0, so a process manager could not tell a requested stop from anything else). `exitCodeForStop()` maps the reasons.
  - A failing stop is logged ("Graceful shutdown failed") instead of being swallowed.
- b558616: A `hasMany` include that reaches the per-request cap of 1000 children no longer stops silently: a list response carries `meta.truncated` (the relation names, also in the OpenAPI document) and a single-record response the `Strutvane-Truncated-Includes` header. `MAX_INCLUDED_CHILDREN` is exported.
- 02b9b42: Messages, help text, generated files and TSDoc no longer name pnpm, corepack or the absorbed `@strutvane/core`/`cli`/`contracts`/`devkit` packages: the `make:model` field-syntax help talks about the `.cmd` shims of npm and npx, the generated database seeder says `sv db:seed`, built-in error codes are owned by `@strutvane/framework`, and the "install the project dependencies" hint of `sv dev` uses the project's own package manager (`packageManager` field, then the lockfile, else npm; `detectPackageManager` and `installCommand` in `/core`).
- e8c4659: `serve()`, `startServer()` (`sv start`) and `sv dev` report a port they cannot bind as `ServerListenError` with a stable `code` (`PORT_IN_USE`, `PORT_ACCESS_DENIED`, `ADDRESS_NOT_AVAILABLE`), the `host` and `port`, and how to change them (`APP_PORT` or `--port`), instead of a raw Node error. `sv dev` checks the port (and loads the config) before starting its watched child, which would otherwise wait for file changes instead of exiting.
- 75bcdc6: Startup failures are reported as configuration problems, not as framework bugs:
  - A project file that cannot be loaded (a syntax error, a throw at the top level of `config/*.ts`, a model or a route file) is a `ProjectLoadError` (`code: 'PROJECT_INVALID'`) naming the file. The CLI shows it with a fix hint and exits 3. Before it printed Node's bare message ("Unexpected error: Expression expected … report the bug").
  - A provider that fails to boot (the database is down at startup) is `BOOT_FAILED` in the CLI, naming the provider, with a hint to check the service and its settings; a boot that never finishes is `BOOT_TIMEOUT`. Both exit 1.
- 9fc0403: The core logger no longer crashes the app when the reader of stdout goes away (EPIPE from a closed pipe, a restarted log shipper, `sv start | head`). The asynchronous stream error used to become an uncaught exception; now the records are counted as dropped, one warning goes to stderr, and the app keeps running. A broken stderr is contained the same way.
- dd1857b: Migrations (and `db:seed`) on Postgres run on their own connection settings instead of the API pool's: no statement timeout (the API's 5 s limit, or a role default, used to kill long index builds and table rewrites half way), no client-side query timeout, one connection, and a `lock_timeout` of 10 s so a migration waiting on a lock held by live traffic fails fast and can be retried. Set it with `DB_MIGRATION_LOCK_TIMEOUT` (milliseconds, or `30s`, `2min`; `0` waits forever); a malformed value is reported as an invalid environment. The new `pool.lockTimeoutMs` option sets `lock_timeout` for any Postgres connection.
- fa77131: A rejected multipart upload no longer leaves a 2-second timer running after it. The wait for temp files to close now clears its timer. Before, every failed upload kept one timer alive, which delayed process exit and piled up under a flood of bad uploads.
- 54c7518: Custom routes (`app/http/routes/*.ts`) are documented in `/openapi.json`: path parameters, who may call them (`x-strutvane-permission`, public or signed-in) and the problem responses.
- d024d3c: Postgres pools are bounded on the client side too. `pool.connectionTimeoutMs` (default `DEFAULT_CONNECTION_TIMEOUT_MS`, 5 s) limits the wait for a pooled connection, so an exhausted pool or an unreachable server fails the request instead of queueing it forever. `pool.queryTimeoutMs` (default `statementTimeoutMs` + 2 s, or 30 s when the statement timeout is off; `0` disables it) fails a query whose server stopped answering (frozen, partitioned), where `statement_timeout` cannot fire; the connection is destroyed rather than reused.
- 4466a5b: On PGlite, datetimes in years 0001–0099 read back correctly. PGlite parsed `timestamptz` text with JavaScript's legacy date parser, which turned `0050` into `1950` and `0001` into `2001`; the driver now parses timestamps itself (`parsePgTimestamp`).
- 01be015: Row actions no longer require a record-less `can()` to pass: a conditional rule ("members update their own records", a role map `own: true` grant) could never be satisfied on show, update, delete or restore. The action is allowed when `can()` allows it or the row filter is not FALSE; delete and restore are now also checked against the record itself, so a record-level refusal (`deny('delete', { when: … })`) is enforced.
- 7a9a2b3: Requests are bounded: when the app takes longer than `requestTimeoutMs` (a `createHttpApp` option, default `DEFAULT_REQUEST_TIMEOUT_MS`, 30 s; `0` disables it) to produce a response, the client gets a 503 `SERVICE_UNAVAILABLE` problem. It covers handlers, middleware and `http.onRequest` hooks that never settle, which used to hold the client and its socket forever. A failure of the abandoned work after the answer is contained. Routes can set `timeoutMs`; a route that raises `bodyLimit` (an upload endpoint) defaults to `UPLOAD_REQUEST_TIMEOUT_MS` (130 s), above the multipart parser's own deadlines. A streamed response body is not cut once it has started.
- 725f202: `http.onResponse` payloads carry `route`, the matched route template (undefined for unmatched requests). Multipart parsing never writes to a temp file after the upload has been rejected.
- 3d0a1ae: Per-route `bodyLimit` and `timeoutMs` are matched on the path the router serves (percent-decoded), so `/api/v1/upl%6Fads` gets the `/uploads` route's own limit and timeout instead of the app-wide ones. A lowered limit can no longer be dodged by encoding a letter of the path.
- bb30f6a: When a provider fails to boot (`sv dev`, `sv start`), the providers that had already booted are shut down again in reverse order. Before, their connections stayed open and could keep the process running after the error was reported.
- 5080aac: The runtime now loads a `.env` file saved with a UTF-8 byte-order mark correctly. Node's `.env` parser kept the mark as part of the first key, so that variable was silently missing at runtime while `sv env:check` reported it as set.
- 45f4405: `serve()` keeps an `error` listener on the Node server for its whole life. An error the listening server emits (an accept failure such as `EMFILE` when the process runs out of file descriptors) is reported through `onError` instead of crashing the process; the server keeps serving.
- 0bb1421: `RunningServer.close()` (and so `sv start`'s shutdown) drains instead of resetting: it stops accepting connections, closes idle keep-alive connections, lets requests already in flight finish (their responses carry `Connection: close`), and only after a grace period (`close({ graceMs })`, default `DEFAULT_CLOSE_GRACE_MS`, 8 s) cuts what is left, aborting those requests' signals. Before, every in-flight request lost its connection the moment shutdown began. `close()` is also idempotent now; a second call used to reject with "Server is not running".
- 645f1a9: On Windows, the built-UI static file server refuses 8.3 short names (`/ENV~1` would open `.env`) and path segments ending in a dot or a space (`/secret.` opens `secret`), which got past the dot-file check.
- 0545054: `@strutvane/framework/testing` exports the `FactoryAttributes` and `RelatedOptions` types.
- 4d8ebe8: Text fields refuse NUL characters (`invalid_format`) instead of failing inside PostgreSQL with a 500, and required string/text fields refuse empty or whitespace-only values (`required`). Manifest capabilities for row actions follow the same rule as the API: allowed when the row filter is not FALSE, so a member who may edit only their own records still sees Edit and Delete.

## 0.1.0-next.0

### Minor Changes

- First implementation of the Strutvane backend and database core (Phase 1):
  
  - Model DSL: `defineModel()` and `field.*` builders (15 kinds, every modifier validated at definition time) with exact type inference (`InferModel`, `CreateInput`, `UpdateInput`) and a validated model registry.
  - Schema compiler and migrations (ADR-0009): Drizzle tables for Postgres and SQLite, a prompt-free planner with an injected rename resolver, destructive-change gating, Postgres row-level security for tenant models (ADR-0007), timestamped migration files that record every decision, and a locked, atomic migrator with drift detection.
  - Data access: per-model repositories with tenant scoping (WHERE clause plus transaction-local `set_config`), in-scope reference checks, soft deletes, keyset and offset pagination, and a QueryFilter compiler that is property-tested equal to the in-memory evaluator on both engines (ADR-0008).
  - HTTP: `createHttpApp()` on Hono with automatic CRUD routes, `POST /query`, the shared list-query protocol (ADR-0011), deny-by-default permissions, hooks, domain events, security headers, body limits, `/health` and `/ready`, and RFC-0003 problems for every failure.
  - OpenAPI 3.1 at `/openapi.json` with `x-strutvane-*` extensions, and the resource manifest at `/.well-known/strutvane.json`.
  - Storage core (RFC-0002): `local` and `memory` disks, signed temporary URLs, streaming multipart parsing with limits enforced while streaming, and magic-byte MIME detection.
  - `@strutvane/framework/testing`: `createTestApp()`, factories (`defineFactory()` with deterministic fake data), `actingAs()`, `refreshDatabase()` and typed request helpers.
  - App runtime for generated projects: the zero-option provider (`@strutvane/framework/provider`, database from `config/database.ts` incl. the create-strutvane shapes), custom routes (`@strutvane/framework/http`, deny-by-default), seeders and hand-written `.sql`/`.ts` migrations (`@strutvane/framework/database`; `defineMigration({ up({ db }) })` runs inside the migrator transaction), `loadProject()` / `bootProject()` / `startServer()`, `policySchema()` for auth policies, `defineResource(Model, config)`, and the CLI commands `dev`, `start`, `build`, `migrate`, `migrate:status` and `db:seed` (`strutvane.commands`).
  - `http.onRequest` hook handlers may add response headers or answer a request themselves (auth endpoints, the log viewer).
