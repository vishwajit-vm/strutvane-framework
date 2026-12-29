## What & why
<!-- What does this change and why? Link the issue/RFC. -->

## Public surface (RFC-0027 §6)
Does this change add or change any of these?

- [ ] an export (`node scripts/public-api.mjs --check` fails until `public-api.json` is updated)
- [ ] an error code
- [ ] a contract (`@strutvane/framework/contracts`)
- [ ] a container token
- [ ] a config key or an env key
- [ ] a field in a command's `--json` output
- [ ] an HTTP behaviour (status, header, body shape, route)

If any box is ticked, link the hub RFC PR here. It must merge before the version PR that releases this change. A short RFC (or an amendment of the RFC this extends) is enough for patch-sized surface.

Hub RFC PR: <!-- https://github.com/vishwajit-vm/strutvane/pull/… or "none: nothing above" -->

## Checklist
- [ ] Tests added or updated (including negative/security cases)
- [ ] Docs/spec updated for any public behaviour change
- [ ] Changeset added (`npx changeset`)
- [ ] No secrets, `.env` or Docker files committed
- [ ] Respects package boundaries (no direct imports of other Strutvane product packages)
