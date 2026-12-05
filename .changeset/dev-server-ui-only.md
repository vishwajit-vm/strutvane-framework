---
"@strutvane/framework": patch
---

`node strut dev` passes explicit `server.fs` and `server.cors` options to Vite, limited to what the UI needs: `fs.strict`, `fs.allow` set to the UI root and the `node_modules` folders, `fs.deny` with Vite's own defaults plus the app's data folders (see the README), and no CORS, since the UI and the API share one origin. A project's `vite.config.*` can still add to `fs.allow` and `fs.deny`.
