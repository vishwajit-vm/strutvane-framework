---
"@strutvane/framework": patch
---

Responses for one user get `Cache-Control: no-store` by default: when an actor was resolved, the request carried `Authorization`, or the response sets a cookie (the `XSRF-TOKEN` cookie included). A `Cache-Control` the handler set is never replaced; `securityHeaders({ cacheControl })` changes the value (one a shared cache may store, such as `public`, applies to anonymous responses only) and `cacheControl: false` adds none.
