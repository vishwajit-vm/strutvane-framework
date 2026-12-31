---
"@strutvane/framework": patch
---

Fix (framework#127, acceptance A-05): `node strut dev` printed `http://127.0.0.1:<port>` for an app whose `APP_URL` is `http://localhost:<port>`, and signing in from that address was refused with a bare 403, because sign-in accepts only `APP_URL`'s origin. `dev` and `start` now print `APP_URL` when it names this server (a loopback bind on the same port, as before for a wildcard bind in Docker). When a local `APP_URL` (plain-http loopback) is not the printed address, for example after `--port 3100` with `APP_URL` still on 3000, the "Server started" log adds a warning that names the fix. An https or non-loopback `APP_URL` (a proxy in front) never gets that advice, and `127.0.0.1` and `[::1]` are never treated as one server. No origin is trusted that wasn't before.
