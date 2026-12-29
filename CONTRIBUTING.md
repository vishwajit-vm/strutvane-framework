# Contributing to Strutvane Framework

Thanks for your interest! Strutvane Framework is part of [Strutvane](https://github.com/vishwajit-vm/strutvane) and is currently in the **design phase**.

## Right now, the most useful contributions are
- Design feedback on the [package spec](https://github.com/vishwajit-vm/strutvane/blob/main/docs/06-package-framework.md) and the [blueprint](https://github.com/vishwajit-vm/strutvane/tree/main/docs), via issues or discussions
- Real-world use cases and requirements from teams building B2B apps
- Pointers to prior art we should learn from

## Ground rules
- Be kind and constructive. We follow the [Contributor Covenant](https://www.contributor-covenant.org/version/2/1/code_of_conduct/).
- Public API and contract changes go through an RFC before code. A new export, error code, contract, container token, config or env key, `--json` field or HTTP behaviour needs a hub RFC PR that merges before the version PR (RFC-0027 §6). `npm run ci` ends with `node scripts/public-api.mjs --check`, which compares every export of the built package with the committed `public-api.json` and fails on any difference; after a reviewed change, run `node scripts/public-api.mjs --write` (after `npx tsdown`) and commit the file.
- Every change ships with tests, docs and a changeset.
- Sign off your commits (Developer Certificate of Origin): `git commit -s`.

## Development (once code exists)
Requirements: Node 24+ and npm 11.19+. Docker is optional and for local services only (never committed).

```bash
npm install
npm run ci   # lint, typecheck, tests with coverage, build, built-package checks (public API)
```
