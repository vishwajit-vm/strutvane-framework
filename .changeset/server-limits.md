---
"@strutvane/framework": patch
---

The Node server has slow-client and connection limits: request headers within 15 s, the whole request within 130 s (the upload deadline plus margin), at most 100 headers parsed and at most 1024 open connections. Set them with `serve(handler, { limits })`, `config/app.ts` `server`, or `SERVER_HEADERS_TIMEOUT_MS`, `SERVER_REQUEST_TIMEOUT_MS`, `SERVER_MAX_HEADERS` and `SERVER_MAX_CONNECTIONS` in `.env`; `0` turns a limit off, and a value that is not a whole number stops the start with `invalid_server_limit`.
