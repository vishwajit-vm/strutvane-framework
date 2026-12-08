---
"@strutvane/framework": patch
---

`node strut <command>` starts with fewer modules (#35). `oxc-parser` (native binding), `magicast` (with `@babel/parser`), `@clack/prompts`, `diff`, `node-diff3` and `busboy` were imported by the CLI's command modules at startup although only a few commands use them; they now load on first use (`lazyRequire` in `src/support/lazy.ts` for synchronous code, `await import()` for the prompter). In a fresh 0.4.1 app, `node strut list` loads 705 modules instead of 753, and no longer loads any of these six packages (median of 5 runs on a loaded Windows laptop: 1,765 ms vs 1,858 ms, and 2,106 ms vs 2,255 ms in a second pair). No public API or behaviour changes: a missing package now fails where it is first needed, with Node's own error, and a failed load is retried on the next call. A source-scan test and the dist smoke test (`list` under a module-load hook) keep these packages off the startup path.
