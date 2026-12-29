---
'@strutvane/framework': minor
---

Export three helpers add-ons used to copy (RFC-0042 X1): `parseJsonSafely` with `JsonLimitError`, `JsonLimitCode` and `JsonLimits` (root entry), `ipBucket` (root entry, next to `RateLimitStoreToken`) and `relationSingular` (`@strutvane/framework/database`). Each is the very function the framework runs, so an add-on's untrusted-JSON parsing, rate-limit keys and relation names match the framework's exactly. The framework's three internal HTML escapers (debug page, error page, API docs page) now delegate to the one public `escapeHtml`; output is unchanged.
