# Logging

> Part of the [`@strutvane/framework` reference](../README.md#documentation). On the docs site: [Logging](https://strutvane-docs.vercel.app/docs/latest/logging/), [Log viewer](https://strutvane-docs.vercel.app/docs/latest/packages/log-viewer/).

Logging is part of the framework, Laravel-style (ADR-0022): channels in `config/logging.ts`, chosen from `.env`, files in `storage/logs/`. The log viewer UI is the separate [`@strutvane/log-viewer`](https://github.com/vishwajit-vm/strutvane-log-viewer) package (log viewer at `/_strutvane/logs`).

```ts
import { Log, logger, report } from '@strutvane/framework/log' // Log is also on /facades

Log.info('Invoice sent', { invoiceId: invoice.id })     // the default channel (LOG_CHANNEL)
Log.channel('payments').warning('Card declined')         // one channel
Log.stack(['daily', 'slack']).critical('Ledger out of balance')
Log.build({ driver: 'single', path: 'storage/logs/imports', name: 'imports' }).info('Done')
Log.withContext({ orderId })                             // every record of this request
Log.shareContext({ release: '2026.11.17' })              // every record, every channel
logger('Cache warmed')                                   // debug on the default channel
report(error)                                            // through the exception handler
```

```ts
// config/logging.ts (optional: the built-in channels work without it)
import { defineConfig } from '@strutvane/framework'
import { defineLoggingConfig } from '@strutvane/framework/log'

export default defineConfig(() =>
  defineLoggingConfig({
    channels: {
      payments: { driver: 'daily', name: 'payments', level: 'info', days: 90 },
      audit: { driver: 'stack', channels: ['daily', 'payments'] },
    },
  }),
)
```

| `.env` key | Default | What it does |
|---|---|---|
| `LOG_CHANNEL` | `stack` | the default channel |
| `LOG_STACK` | `daily` | the channels of the built-in `stack`, comma-separated |
| `LOG_LEVEL` | `debug` in `local`, else `info` | lowest level written (`debug` … `emergency`; `trace`, `warn`, `fatal` work too) |
| `LOG_DAILY_DAYS` | `14` | days a `daily` channel keeps (whole days; `0` keeps all) |
| `LOG_FORMAT` | `line` | `line` (`[2026-11-15 10:22:01.123] local.ERROR: Payment failed {"invoice":42}`) or `json` (NDJSON, for shippers) |
| `LOG_MAX_FILE_SIZE` | `100mb` | size of one file; then a new part (`…-2.log`) starts, never a rename |
| `LOG_PATH` | `storage/logs` | the log folder (inside the project, or an absolute path) |
| `LOG_SLACK_WEBHOOK_URL` | none | the `slack` channel's webhook (`https://` only) |
| `LOG_DEPRECATIONS_CHANNEL` | `null` | where `Log.deprecation()` writes |

- **Drivers:** `single` (`strutvane.log`), `daily` (`strutvane-YYYY-MM-DD.log`), `stack`, `stderr`/`stdout` (containers: `LOG_CHANNEL=stderr`, `LOG_FORMAT=json`), `slack` (`critical` and up by default, at most one message per 10 s with a count of the rest, through the SSRF-guarded client), `null` and `custom` (`via: (context) => transport`). Name channels freely. The file drivers create new log files with mode `0o640` (owner read/write, group read; the umask can only remove bits), and refuse to write when the log file itself is a symbolic link or not a regular file, with an error that names the file. The log viewer and the `log:*` commands skip such a file too. POSIX opens files with `O_NOFOLLOW`; Windows has no such flag, so it checks with `lstat` before opening and again after, which still leaves a short window, so keep `storage/logs` writable only by the app's own account. A log file with a second hard link is refused for writing too. Known limit: a linked directory such as `storage/logs` is followed on purpose.
- **A channel's `path`** is its folder (`path: 'storage/logs/imports'`). Laravel's form, a path to a `.log` file, works too since 0.6.1: `path: 'storage/logs/strutvane.log'` means the `storage/logs` folder with the base name `strutvane` (so `strutvane-YYYY-MM-DD.log` for `daily`). An explicit `name` wins over the file's stem. Before 0.6.1 such a path became a folder named `strutvane.log`.
- **Every record** carries the request id, the signed-in user (`actorId`) and the tenant when it is written during a request. Every process other than the main one writes its own files (`…worker-2.log`), so the size cap holds with several writers; `compareLogFiles` orders them, never a string sort.
- **Always on, never configurable:** redaction (sensitive keys at any depth, and secrets in text: JWTs, bearer tokens, `Authorization:` header values, URL passwords, webhook URLs, `password=…`, API keys, card numbers, and [secret path segments](#secret-path-segments) packages register; the same matcher is public as `redactString` and `createSanitizer` in `/log`, with a named `profile`: `'strict'`, the default and what logs use, or `'records'`, which keeps the words `Basic …` / `Token …` in stored business data (never after an `Authorization:` header); there is no rule list and no off switch. Logs are always `'strict'`: `createPipelineLogger()` and `createEmitter()` take extra keys and patterns, never a profile or a sanitiser function), one record per line (newlines, ANSI and bidirectional controls are escaped), a bounded queue that drops `debug`/`info`/`notice` before errors and says how many, a stderr fallback with one warning per outage, and a bounded drain when the app shuts down (a hung disk never hangs the exit).
- **Mistakes:** an invalid `config/logging.ts` fails the boot with every problem listed (`invalid_logging_config`); a bad `.env` value (`LOG_LEVEL=loud`, `LOG_PATH=../../etc`) never does: the default is used and one warning names the key.
- **Commands:** `node strut log:tail [--level=warning] [--channel=payments] [--grep=text] [--since=15m] [-n 50] [--no-follow]`, `log:list [--channel=…]`, `log:clear [--days=N] [--channel=…]` (asks first; `--force` or `--yes` without a terminal). They read the config without booting the app, so they work when it can't start.
- **Tests:** bind a memory logger with `app.container.value(LoggerToken, memory)`; `Log.info()` and friends write to it (`critical` → `fatal`, `notice` → `info` for a plain `Logger`). The pipeline's benchmark budgets run with `npm run test:perf`.

## Secret path segments

Some routes carry a one-time secret in the URL path itself, such as a team invitation link (`/team-invitations/<token>`). Such a token looks like any other id, so no built-in pattern can recognise it: the package that owns the route registers its shape once, at boot, and every path that matches is written as `{token}` from then on.

```ts
import { registerSecretPathSegments } from '@strutvane/framework/log' // also on /core

// in the package's service provider, register()
registerSecretPathSegments([
  { pattern: 'team-invitations/{token}', except: ['accept'] }, // POST /team-invitations/accept is a route
  'reset-password/{token}',
])
// Log.info('Opened', { url: '/api/auth/team-invitations/9f3c…' })  →  {"url":"/api/auth/team-invitations/{token}"}
```

- **Where it applies:** every string in every log record (messages, fields at any depth, error messages and stacks) in core's fallback logger and in the logging pipeline, the request path the exception handler logs, the problem's `instance` (a problem body is logged and shown in support tools too), and the developer error page. Packages that log requests from `http.onResponse` get it for free as long as they log through the framework's logger; still prefer the payload's `route` template, which never holds the value.
- **Patterns:** segments separated by `/`; literal segments match as written, each `{name}` marks a secret segment and is shown as `{name}`. A pattern needs at least one literal segment (a pattern of placeholders only would hide every path) and at most 16 segments. It matches anywhere in a path, so the prefix the app mounts the package under (`/api/auth`) does not matter, and inside full URLs and free text too. `except` lists values that are real routes; they are compared exactly, so anything else in that place (`ACCEPT`, `%61ccept`) is hidden.
- **Fails closed:** segments are compared percent-decoded and case-insensitively, `%2F`, `%5C` and `\` split segments as a router or URL parser would, empty segments (`//`) are skipped, and `.` / `..` are matched both as written and resolved. A secret segment is replaced whole. Repeated segments (`/team-invitations/team-invitations/<token>`) cannot shift the match off the token. When in doubt, more is hidden, never less.
- **Grow-only and process-wide**, like `registerSensitiveKeys`: a registration can never make a logger reveal more, and the same rule twice is harmless. A malformed rule throws a `TypeError` that says how to fix it; at most 1,000 rules can be registered. Matching is linear in the length of the text (no backtracking regular expressions), and costs nothing while no rule is registered.

**Reverse proxies need the same rule.** nginx, Caddy, a load balancer or a CDN write their own access logs from the raw request line, which the framework never sees. Rewrite the path there too, or drop it. For nginx:

```nginx
# http { … }: log the path with the token replaced, never $request or $request_uri
map $uri $loggable_uri {
    "~^(?<head>.*/team-invitations/)(?!accept(?:/|$))[^/]+(?<tail>.*)$"  "${head}{token}${tail}";
    default  $uri;
}
log_format redacted '$remote_addr - [$time_local] "$request_method $loggable_uri" $status $body_bytes_sent';
access_log /var/log/nginx/access.log redacted;
```

nginx decodes `$uri` (so `%2F` and `..` are already resolved there); the default `combined` format logs `$request`, the raw line with the token, so replace it everywhere the route is served. Hosted load balancers and CDNs that can't rewrite log fields should not log the path for these routes.
