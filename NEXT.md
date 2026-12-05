# Dev server file serving, response defaults, server limits, make:controller (0.3.x patch)

Worktree `C:\personal_projects\strutvane\packages\_work\fw-vapt`, on top of `origin/main` 0.3.0
(PR #14 merged in, no-ff). Patch changesets only; `changeset version` not run (plain 0.x).

## Done
- `node strut dev` (`src/runtime/dev-ui.ts` `devUiServerOptions`): Vite runs with `fs.strict`,
  `fs.allow` = UI root + `node_modules` folders, `fs.deny` = Vite's defaults + `*.sqlite*` +
  the project's `database/`, `storage/`, `config/`, `.strutvane/local/` (absolute and real path,
  glob-escaped), `cors: false`. `vite` is now a dev dependency, for the real-Vite test.
- `Cache-Control: no-store` on responses for one user (actor, `Authorization`, or a cookie set,
  the `XSRF-TOKEN` cookie included) unless the handler set its own (`src/http/app/kernel.ts`,
  `src/security/secure-headers.ts`).
- An `https://` `APP_URL` makes the `XSRF-TOKEN` cookie `Secure` and turns on HSTS (production)
  without a trusted proxy; applications read `config('app.trustProxy')` (`TRUST_PROXY`) when
  `bootstrap/app.ts` trusts no proxy itself; `node strut doctor` warns `proxy-https`.
- Node server limits (`src/runtime/server-limits.ts`, wired in `serve.ts` and `server.ts`):
  headers 15 s, request 130 s, 100 headers, 1024 connections; `config/app.ts` `server` or
  `SERVER_*` env; bad value → `invalid_server_limit` before the port opens.
- `node strut make:controller [--resource] [--model=<Model>]` (`src/console/commands/app/make.ts`,
  `stubs.ts`).

## Tests (each fails with its src change reverted; checked)
- `test/runtime/dev-ui-files.test.ts` (real Vite, every URL form, both UI layouts, CORS)
- `test/app/personal-responses.test.ts` (incl. the blog fixture's CRUD API and a configured `public` value), `test/app/request-security.test.ts`
- `test/runtime/server-limits.test.ts` (real sockets; both start paths give `BootError('invalid_server_limit')`)
- `test/commands/make.test.ts`, `test/runtime/resource-generation.test.ts`, `test/commands/app-inspect.test.ts`

## Follow-ups (other repos)
- skeleton / create-strutvane: `SERVER_*` keys in `.env.example` (decision #132).

## Gate
See the PR description for the 3 runs.
