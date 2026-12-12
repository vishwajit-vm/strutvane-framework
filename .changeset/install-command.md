---
"@strutvane/framework": patch
---

`node strut install:<name>` now works for every installed package that declares an installer (`strutvane.installer` in its package.json), as the add-on READMEs say: `npm install @strutvane/inspector`, then `node strut install:inspector`. It runs the same installer as `node strut add <name>` (same answers as flags, `--dry-run --diff`, the same compatibility and safety checks), without calling the package manager. The commands are found from the project's dependencies, never from a list of known names, and appear in `node strut list`. A package that ships its own `install:<name>` command (such as `install:auth`) keeps it. An `install:<name>` with nothing to run now says why and what to run instead: the package is not installed (`node strut add <name>`), is not a dependency of the project, or has no installer.
