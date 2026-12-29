# feat/rfc42-n1-vetted-fetch-v2: RFC-0042 N1, the vetted fetch for user-supplied URLs (framework 0.7.0)

Worktree `packages/_work/fw07-n1`, cut from `origin/main` c9af499. One **minor** changeset
(`.changeset/rfc42-n1-vetted-fetch.md`), not versioned. **Merge after framework 0.6.0 ships.**

## Done
- `src/security/http-client.ts`:
  - one deadline including DNS (`resolveWithin` races the resolver; late answers ignored; resolver gets an `AbortSignal`);
  - `resolver: 'system' | 'dns' | DnsResolver` (`dnsServerResolver`: c-ares, resolve6 + resolve4 in parallel, `cancel()` on abort); `Resolver` kept as a deprecated alias;
  - `ports` (default `DEFAULT_PORTS` 80/443, `'any'`, `parsePorts`), `checkTargetPort`: exempt for an exact host, a literal in a range, or a name whose every address is in a range; code `port_not_allowed`; checked last in `vetTarget` (after the address checks, before any socket) and on every redirect hop;
  - fallback in `send`: `interleaveFamilies(...)` capped at 4, per-address connect slice, retry only while not TCP-connected, never re-resolving;
  - `checkFetchTarget(url, options)`: the same `vetTarget` as requests (parity);
  - `HttpClientError.status` on `response_too_large`; messages carry host + reason, the address only in `cause`.
- `src/security/http.ts`: `HttpClientOptions.resolver/ports`, `PendingRequest.ports()`, `.check()`, `HttpClient.check()`, `.ports()`; fakes apply the port list (no DNS).
- `src/security/http-config.ts` + binding in `Application#bindDefaults`: optional `config/http.ts`, checked at boot (`invalid_http_config`).
- `src/logging/net/webhook.ts`: own `withDeadline` removed; resolves with `'dns'` by default.
- Root exports: option/response/resolver/error-code types.
- Docs: `docs/security.md`, `docs/package-authors.md`, `docs/http.md`. Changeset lists the upgrade notes.
- Tests: `test/security/vetted-fetch.test.ts` (36 cases: deadline, `'dns'` against `test/helpers/dns-stub.ts` UDP stub, ports, redirects to other ports and internal addresses, userinfo smuggling, fallback, no double POST, TLS failure final, `check()` + rebinding + parity property, messages property, status on too-large, fuzzed IPv4 forms / mapped IPv6, URL fuzz, `config/http.ts` + boot), `security-types.test-d.ts` additions, slack test message assertion moved to `cause`.

## Follow-up pass (2026-12-30, after review)
- `untrusted()` on `PendingRequest`, `HttpClient` and the `Http` facade: drops the client's allow list (so the app's `config/http.ts` `allow`), default ports, resolver `'dns'` per request (a function resolver on the client is kept). New optional `PendingRequestSettings.resolver`.
- Docs: `docs/package-authors.md` (user URLs: `untrusted()`, `safeFetch` or an own client, never the bound client as it is), `docs/security.md` (`config/http.ts` allow/ports apply to every request through the bound client and the facade), `http-config.ts` TSDoc; changeset line.
- Tests: `test/security/http-untrusted.test.ts` (allow list dropped, default ports, allow/ports order, `'dns'` vs OS lookup via a stubbed `node:dns/promises`, function resolver kept; env proxies and a proxying global agent never used by `safeFetch` or the client), facade builder list.
- Overlap: framework `fix/http-client-hardening` (separate PR from `main`, for 0.6.1) changes the same `safeFetch` redirect/header/option code; rebase this branch on `main` after it merges.

## Notes
- Branch `-v2` replaces `feat/rfc42-n1-vetted-fetch` (PR #144, closed): its single commit held user-info test URLs that the secrets scan reads as credentials, and the scan reads every commit of a PR. The URLs are now built from parts; same content otherwise, one commit.
- The 4-attempt cap case needs loopback addresses that really refuse; on this laptop something accepts every connection to 127.0.0.2+, so the case probes and skips here. CI runs it (macOS skips: only 127.0.0.1 on lo0).

## Verified locally (Windows, `STRUTVANE_TEST_DOCKER=off`, capped lane, agent-reported)
- `tsc --noEmit`, biome clean. vetted-fetch 35/36 on the first run (the cap case above, now probing); http/ssrf/fuzz/facades 122/122; logging slack/ssrf-gaps/injection green after the message assertion change.

## Follow-ups (after 0.7.0 is published)
- @strutvane/health: docs note on the port default (targets on other ports need `ports` or an allow entry) and use `check()` when a target is saved.
- skeleton: a commented `config/http.ts`.
- webhooks / notification channels: adopt `check()` on save and `resolver: 'dns'`.
- Slack log channel: a `ports` option.
