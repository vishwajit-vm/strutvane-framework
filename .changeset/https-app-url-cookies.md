---
"@strutvane/framework": patch
---

An `https://` `APP_URL` now makes the `XSRF-TOKEN` cookie `Secure` and turns on HSTS (in production), like the session cookie, also when no proxy is trusted. Applications read `TRUST_PROXY` (`config/app.ts` `trustProxy`) as the number of proxies in front of the app when `bootstrap/app.ts` does not call `trustProxies()` itself, and `node strut doctor` warns (`proxy-https`) about an `https://` `APP_URL` with no trusted proxy.
