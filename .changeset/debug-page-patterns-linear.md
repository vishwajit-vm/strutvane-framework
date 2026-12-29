---
"@strutvane/framework": patch
---

Debug page: the JWT pattern now runs in linear time on long input. URL passwords are hidden by the same rule the logs use. A long message or hint is redacted before it is cut, so a secret that crosses the cut is never shown in part.
