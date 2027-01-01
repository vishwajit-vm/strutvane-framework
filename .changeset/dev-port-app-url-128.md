---
"@strutvane/framework": patch
---

Fix (framework#128): without Docker, `node strut dev --port 3100` in a local app moved only the listening port; `APP_URL` stayed on the old port, so signing in from the new address was refused with 403 (sign-in accepts only `APP_URL`'s origin). With `APP_ENV=local`, a plain-http loopback `APP_URL` on another port now follows `--port` for that run only (same host form and path, `.env` unchanged), and `dev` prints one line saying so. An https or custom-host `APP_URL`, a wildcard bind (a container) and every other environment are unchanged. The `port_in_use` hint now also says to set `APP_URL` to the same port when you change `APP_PORT`.
