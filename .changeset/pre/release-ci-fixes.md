---
"@strutvane/framework": patch
---

`node strut models` shows app-relative policy paths when the project folder is reached through a link (on macOS the temp folder `/var/…` is really `/private/var/…`): the policy's resolved path is now compared with the resolved project root instead of cutting the root's length off it. Example credentials in tests and doc comments carry the secrets scanner's ignore marker.
