---
"@strutvane/framework": patch
---

`node strut --version`, `about`, `help`, `list` outside an app and every `<command> --help` start several times faster (#35). The command line used to import every built-in command's code at start-up (the queue, mail, scheduler, cache and generator modules, devkit and zod), only to print a line. Built-in commands are now registered from a small generated manifest of their names, help text, arguments and flags, and each one imports its code when it runs. Help, `list`, option parsing, error codes and exit codes are unchanged (checked against golden files recorded before the change). The Zod schemas the root entry used to build at module load (the `POST /query` body and two OpenAPI schemas) are now built on first use, with the same validation. No public API changes; contributors adding a built-in command run `node scripts/command-manifest.mjs`, and a test fails until they do.
