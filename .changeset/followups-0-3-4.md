---
"@strutvane/framework": patch
---

Follow-ups from the 0.3 acceptance run and docs review:

- `node strut make:test <Name>` in an app writes a test like the skeleton's: `tests/feature/<name>.test.ts` boots the app in-process and sends requests to `app.handle()` (migrating the test database first when the app has `tests/support/test-database.ts`), and `--unit` writes `tests/unit/<name>.test.ts`, which boots nothing. It used to write the old `createTestApp({ resources: [] })` template. A trailing `Test` word is dropped from the name (`OrderTotalsTest`, `order-totals-test`; `Latest` stays `latest`), `--model=<Model>` imports the app's model, an existing file is kept unless `--force`, and `--e2e` is refused in an app (it has no Playwright set up). The generated files type-check under the app's strict tsconfig.
- The list-query docs now say what the parser does: a multi-value filter repeats the key (`filter[status][in]=draft&filter[status][in]=sent`); a comma is part of the value, never a separator.
- The `queue_job_unknown` hint names the two real ways to register a job: export it from a file under `app/jobs/`, or call `app.make(QueueManagerToken).jobs.register(Job)` in a provider's `boot()`. It used to name `app.jobs.register`, which doesn't exist.
- The `MAIL_LOG_BODIES` docs match the code: unset or empty, the `log` mailer writes the subject, addresses, attachment names and bodies in the development environments (`local`, `development`, `testing`, `test`) and not in any other; `true`/`1` or `false`/`0` win in any environment.
- Configured framework table names are treated as internal: the table names set in `config/queue.ts`, `config/cache.ts` (a `database` store) and `config/notifications.ts` get no generated resource, sidebar entry or route, also when their migration was generated before the `{ internal: true }` flag existed. `migrate`, `migrate:*` and `sync` now read (run) those three config files as the app does, so a config file that throws stops them with `config_file_unreadable` naming the file; the app applies the same names at boot.
