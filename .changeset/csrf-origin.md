---
"@strutvane/framework": patch
---

fix: the CSRF check also compares the Origin header on API writes. An unsafe request (POST, PUT, PATCH, DELETE) that carries the session cookie and an `Origin` header now needs that origin to be the app's own (`APP_URL` or the request's own origin) or one listed in `csrf.origins`, the same origins the auth endpoints accept for sign-in and sign-out. Otherwise it is refused with 419 `csrf_token_mismatch`. Requests without an `Origin` header and bearer-token requests are unchanged. If your front end runs on another origin, list it in `csrf.origins` in `config/session.ts`; behind a proxy that rewrites `Host`, set `APP_URL` to the address the browser uses.
