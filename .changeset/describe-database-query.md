---
"@strutvane/framework": patch
---

`describeDatabase` drops a connection URL's query string and fragment as well as its password, and shows the TLS mode from the settings instead (`postgres://app@db/shop (TLS: require)`).
