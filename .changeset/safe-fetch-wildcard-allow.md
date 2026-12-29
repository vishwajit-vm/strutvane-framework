---
"@strutvane/framework": patch
---

HTTP client: `allow` entries are now trusted by kind. An exact host name (`billing.internal`) is still reached whatever it resolves to, and a CIDR range or address (`10.20.0.0/16`) by any name that points into it. A wildcard host (`*.internal`) now only lets the names through: the addresses they resolve to are checked like any other, so a loopback, private, link-local, metadata or IPv4-mapped address under a wildcard is refused (`ssrf_blocked`) unless an allowed range covers it. Apps that reach internal services through a wildcard add the range next to it, for example `allow(['*.internal', '10.20.0.0/16'])`; `*.localhost` likewise needs `127.0.0.0/8` or `::1/128`. Applies to `safeFetch`, `HttpClient`/`Http`, and the webhook and Slack log channels. Documented in the TSDoc and `docs/security.md`.

HTTP client: refuse more cloud host addresses. The address guard now also refuses the cloud host-agent address `168.63.129.16` (in every IPv6 spelling that embeds it), which sits in public address space and so was not covered by the special ranges. Other well-known metadata endpoints (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `192.0.0.192`, `fd00:ec2::254`, `fd20:ce::254`) were already inside refused ranges and now have their own tests.
