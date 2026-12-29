---
"@strutvane/framework": patch
---

Logging: packages can register path segments that are secrets with `registerSecretPathSegments` (from `@strutvane/framework/log` and `/core`), such as `{ pattern: 'team-invitations/{token}', except: ['accept'] }`. From then on every log record, the path the exception handler logs, the problem's `instance` and the developer error page show the segment as `{token}`. Matching is always on, fails closed (percent-encoded and case variants, encoded slashes, backslashes, empty and dot segments, repeated segments) and runs in linear time. `docs/logging.md` shows the same rule for reverse proxies (#56).

Tests: the queue's real-time `--max-time` test holds its second job until after the deadline, so a timer that wakes a few milliseconds early on a slow runner no longer makes it flaky (#79).
