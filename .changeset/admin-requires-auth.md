---
"@strutvane/framework": minor
---

The admin is never served without sign-in outside local development (hub RFC-0030 §4). When the app serves a UI (`dist/web` or Vite) and no `PermissionProvider` is bound, the boot stops with `admin_requires_auth` unless `APP_ENV` is `local` or `testing`, even with `publicApi: true`; there is no override. In `local` and `testing` the UI and `/.well-known/strutvane.json` answer only a browser on this machine: a loopback socket peer (never a forwarded address), no forwarding header (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`: tunnels and local proxies), and a `Host` of `localhost`, `*.localhost` or a loopback IP (DNS rebinding); anything else gets a 404. Apps with sign-in, or without a UI, are unchanged. No new public exports.
