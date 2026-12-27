---
"@strutvane/framework": minor
---

The admin is never served without sign-in outside local development (hub RFC-0030 §4). When the app serves a UI (`dist/web` or Vite) and no `PermissionProvider` is bound, the boot stops with `admin_requires_auth` unless `APP_ENV` is `local` or `testing`, even with `publicApi: true`; there is no override. In `local` and `testing` the UI and `/.well-known/strutvane.json` answer only clients on this machine (loopback); any other or unknown address gets a 404. Apps with sign-in, or without a UI, are unchanged. No new public exports.
