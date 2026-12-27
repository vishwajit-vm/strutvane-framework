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
- **Every record** carries the request id, the signed-in user (`actorId`) and the tenant when it is written during a request. Every process other than the main one writes its own files (`…worker-2.log`), so the size cap holds with several writers; `compareLogFiles` orders them, never a string sort.
- **Always on, never configurable:** redaction (sensitive keys at any depth, and secrets in text: JWTs, bearer tokens, URL passwords, webhook URLs, `password=…`, API keys, card numbers), one record per line (newlines, ANSI and bidirectional controls are escaped), a bounded queue that drops `debug`/`info`/`notice` before errors and says how many, a stderr fallback with one warning per outage, and a bounded drain when the app shuts down (a hung disk never hangs the exit).
- **Mistakes:** an invalid `config/logging.ts` fails the boot with every problem listed (`invalid_logging_config`); a bad `.env` value (`LOG_LEVEL=loud`, `LOG_PATH=../../etc`) never does: the default is used and one warning names the key.
- **Commands:** `node strut log:tail [--level=warning] [--channel=payments] [--grep=text] [--since=15m] [-n 50] [--no-follow]`, `log:list [--channel=…]`, `log:clear [--days=N] [--channel=…]` (asks first; `--force` or `--yes` without a terminal). They read the config without booting the app, so they work when it can't start.
- **Tests:** bind a memory logger with `app.container.value(LoggerToken, memory)`; `Log.info()` and friends write to it (`critical` → `fatal`, `notice` → `info` for a plain `Logger`). The pipeline's benchmark budgets run with `npm run test:perf`.
