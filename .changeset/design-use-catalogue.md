---
"@strutvane/framework": patch
---

`node strut design:use` derives its designs from the catalogue instead of a hard-coded list (#83, RFC-0028 §4, decision #156). A design is a package `@strutvane/design-<name>` whose package.json declares `"strutvane": { "kind": "design", "id": "<name>" }`, so a new design (Strata) needs no framework release.

The derived list is still an install allowlist, and it fails closed: before anything is installed or written, a malformed name, a name the registry does not know (`unknown_design`, exit 2), a package without that `strutvane` block (`design_not_declared`, exit 3) or with another id (`design_id_mismatch`, exit 3), and a registry that can't be asked (`design_catalogue_unavailable`, exit 1) are refused, each with a catalog message and a hint that says how to fix it. A design that is already installed is checked from its own package.json, so switching back to it works offline. A package that turns out not to be a design once installed is removed again and no file changes.

The first-party designs (crisp, strata, vivid) are the catalogue's fallback, so `node strut design:use strata` works in generated apps and `crisp` / `vivid` behave as before: they are installed when the registry can't be asked, and a release of theirs published before the `strutvane` block (`@strutvane/design-vivid@0.5.0`) is still accepted. A block that contradicts the name is refused even for them.

Subpath imports of the design are switched too: `import '@strutvane/design-crisp/fonts.css'` (either quote style, in `resources/ui/main.tsx` and `config/ui.ts`) becomes `'@strutvane/design-strata/fonts.css'`. If the new design does not export that subpath, `design:use` refuses (`design_subpath_missing`, exit 3, naming the file and line) before writing any file and removes the package it installed, so no import is left pointing at a removed package. Imports of other packages (`@strutvane/design-crisp-dark`, `@strutvane/ui`) are untouched.

**Action for design authors:** a design package must declare `"strutvane": { "kind": "design", "id": "<name>" }` in its package.json, or `design:use` refuses to install it. Apps need no change; `design:use` of the design an app already uses is never refused.
