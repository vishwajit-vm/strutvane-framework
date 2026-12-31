---
"@strutvane/framework": patch
---

RFC-0027 §6 / §10 Q6 (framework#86): the repository now enforces the public-surface question. The pull request template asks whether a change adds an export, an error code, a contract, a container token, a config or env key, a `--json` field or an HTTP behaviour (a yes needs a hub RFC PR that merges before the version PR), and `npm run ci` ends with `node scripts/public-api.mjs --check`, which compares every export of every entry point of the built package (types and values, read from the published `.d.mts` files) with the committed `public-api.json` and fails on any added, removed or re-kinded name. No change to the published package.
