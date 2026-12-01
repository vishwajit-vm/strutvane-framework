---
"@strutvane/framework": minor
---

The CSRF check is stricter: every unsafe request that carries the session cookie needs the session's token (`X-XSRF-TOKEN`, `X-CSRF-TOKEN` or a form's `_token`), as the security model describes; same-origin request headers are no longer accepted in its place. `Sec-Fetch-Site: cross-site` / `same-site` and a `null` or malformed `Origin` are refused even with a token, unless the `Origin` is the app's own or listed in `csrf.origins`. `@strutvane/ui` and the generated client already send the token; server-rendered forms need `csrf_field()` / `<CsrfField />`.
