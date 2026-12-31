---
'@strutvane/framework': minor
---

The vetted fetch for user-supplied URLs (RFC-0042 N1). `safeFetch` and the `HttpClient` now:

- keep **one deadline** that includes name resolution (a resolver that never answers ends in `timeout` at the deadline, with no socket opened; a resolver function receives an `AbortSignal`);
- take `resolver: 'system' | 'dns'` (`'dns'` asks DNS servers directly, IPv6 and IPv4 in parallel, and is cancelled at the deadline) or a function (type `DnsResolver`; `Resolver` stays as a deprecated alias);
- allow **ports 80 and 443 only** by default (`ports: [...]` or `'any'`; `PendingRequest.ports()`), checked before connecting and on every redirect hop, with the new error code `port_not_allowed`. An exact allowed host, an address in an allowed range, or a name whose every address is in an allowed range keeps every port;
- try up to four checked addresses (families interleaved) when a TCP connection fails, never resolving again and never retrying after a byte was written;
- offer `check(url)` on the client and on a pending request: the request's pre-send checks, without sending;
- offer `untrusted()` on the client, on a pending request and on the `Http` facade, for user-supplied URLs: it drops the client's allow list (the app's `config/http.ts` `allow` included), goes back to ports 80 and 443 and resolves with `'dns'`;
- put the HTTP status on `response_too_large` (`HttpClientError.status`);
- say the host and the reason in messages, never the address (it moved to `cause`);
- read an optional `config/http.ts` (`allow`, `ports`, `resolver`, `timeoutMs`, `maxBytes`) for the bound client, checked at boot (`invalid_http_config`).

The root entry also exports `safeFetch`'s option, response, resolver and error-code types.

**Upgrading:** a URL on a port other than 80/443 is now refused unless its host is exactly allowed, its addresses are in an allowed range, or you set `ports`; a slow resolver now counts against `timeoutMs`; code that matched the address in an `ssrf_blocked` message should read `error.cause`. The webhook and Slack log channels now resolve with `'dns'`.
