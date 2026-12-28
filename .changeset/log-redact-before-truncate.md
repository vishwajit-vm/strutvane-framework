---
"@strutvane/framework": patch
---

Logging: strings are redacted before they are cut to their maximum length (the pipeline's sanitiser, core's fallback logger and the transport error text), and a cut never splits a redaction marker. Redaction reads a bounded window past the cut, so very large strings stay cheap, and the JWT pattern now runs in linear time.
