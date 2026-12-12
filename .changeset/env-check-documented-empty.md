---
"@strutvane/framework": patch
---

`node strut env:check` (and `doctor`) no longer warn about keys that are empty in `.env` when `.env.example` leaves them empty too: the skeleton writes those empty on purpose, because an empty value means the default (a new app got 34 such warnings, for `DB_PORT`, `REDIS_URL`, `MAIL_EHLO_DOMAIN` …). An empty key that the example gives a value, and an empty `APP_KEY`, are still reported, and `--strict` still reports every empty key.
