---
"@strutvane/framework": patch
---

Multipart uploads keep the files' request order. `files`, `filesIn(name)` and `file(name)` of a parsed multipart request (`parseMultipart`, `c.multipart()`) now list the files in the order the client sent them; before, files were listed in the order their temp files finished writing, so a large file sent first could appear after a smaller one sent next.
