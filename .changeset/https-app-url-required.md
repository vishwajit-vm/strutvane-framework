---
"@strutvane/framework": minor
---

**BREAKING (part of framework 0.6.0, decided by the project lead on 28 Dec 2026; framework#61): `node strut start` and `dev` refuse to start in production when `APP_URL` is not https.** 0.5.7 only logged an error line. With `APP_ENV=production` (an unset `APP_ENV` included) and an `APP_URL` that is not an https URL (http in any letter case, `ws://`, `wss://` or another scheme, no scheme, empty, or not set at all; loopback hosts such as `http://localhost`, `http://127.0.0.1`, `http://[::1]` and `*.localhost` included), the start stops after boot and before the port opens with the new code `app_url_not_https` (exit code 3). Its message and hint come from the CLI catalog (`cli.error.app_url_not_https`, `cli.hint.app_url_not_https`, RFC-0003): set `APP_URL` to the public https URL people open; behind a TLS-terminating proxy that is still the https URL, with `TRUST_PROXY` set. Only the URL's origin is printed.

- **Opt-out:** `APP_REQUIRE_HTTPS=false` (or `0`, `no`, `off`), only for a proxy that rewrites the scheme and makes the cookies Secure itself. The app starts and logs one warning on every start. Unset, empty or any other value keeps the refusal on, so a typo fails closed.
- **Changed:** `APP_REQUIRE_HTTPS` is now on by default; with `APP_REQUIRE_HTTPS=true` (0.5.7's opt-in) the refusal's code is `app_url_not_https` instead of `insecure_configuration`.
- **Unchanged:** other environments are not checked; commands such as `migrate` still run; `security:check` and `doctor` (`app-url-https`) fail with the same text, also with the opt-out.
- **New:** `BootError` takes an optional `params` record (`new BootError(code, message, hint, { params })`) that the CLI renders its `cli.error.<code>` / `cli.hint.<code>` catalog entries with; exported type `BootErrorOptions`.

**Upgrading:** run `node strut doctor` or `node strut security:check` on 0.5.7+ first: they fail on exactly the deployments that this version refuses. Fix `APP_URL` (see docs/security.md, "Production requires an https `APP_URL`"). All 0.6 upgrade steps, for apps and add-ons: docs/upgrading.md, "0.5 → 0.6".
