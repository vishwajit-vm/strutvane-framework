---
"@strutvane/framework": patch
---

Fix (framework#127, acceptance A-05): `node strut dev` printed `http://127.0.0.1:<port>` for an app whose `APP_URL` is `http://localhost:<port>`, and signing in from that address was refused with a bare 403, because sign-in accepts only `APP_URL`'s origin. `dev` and `start` now print `APP_URL` when it names this server (a loopback bind on the same port, as before for a wildcard bind in Docker). When the printed address is not `APP_URL` (another port after `--port`, another host name, https behind a proxy), the "Server started" log adds a warning that names the fix. No origin is trusted that wasn't before.
