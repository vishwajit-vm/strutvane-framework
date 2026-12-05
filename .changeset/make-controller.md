---
"@strutvane/framework": patch
---

New `node strut make:controller <Name>Controller`: a plain controller in `app/http/controllers/`, or with `--resource` (or `--model=<Model>`) a CRUD controller extending `ResourceController`. Its `prepareForStore` sets `owner_id` from the signed-in user when the table has that column, and it keeps the admin-only fallback until the model has a policy. Named after the model, `node strut migrate` registers it in `routes/resources.gen.ts` in place of the generated controller; the command that file and the owner policy refer to now exists.
