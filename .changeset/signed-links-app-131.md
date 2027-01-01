---
"@strutvane/framework": patch
---

Signed links of private disks now work in an Application (#131). `temporaryUrl()` built a valid link, but only the old v1 runtime mounted the route that checks it, so every link answered 404. The Application now serves them at the path the link uses (the disk's `url` path, else `/storage/<disk>`), ahead of the public disk, and only for requests that carry a signature: a bad or expired signature answers 403, and the file goes out `private, no-store` with the same safe headers as before. A storage manager bound by a provider (`@strutvane/files`) still serves its own links.
