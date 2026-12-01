---
"@strutvane/framework": patch
---

Generated CRUD API fixes from the 2026-12-01 acceptance run of a new app:

- `node strut migrate` links `routes/resources.gen.ts` into `routes/api.ts` even when a comment in `routes/api.ts` mentions the generated file (the skeleton's does): it now looks for a real `import … from './resources.gen.ts'` that is used, not for the text. When the generated file exists but `routes/api.ts` does not use it, every migrate prints the two lines to add instead of staying silent.
- The UI manifest (`/.well-known/strutvane.json`) lists resources that have no policy file for the admins the API serves them to (the generated controller's admin-only fallback); everyone else still sees nothing of them.
- Manifest fields carry the column's literal default as `schema.default` (`{ type: 'boolean', default: true }`), so create forms can start from it.
