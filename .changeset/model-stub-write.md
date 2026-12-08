---
"@strutvane/framework": patch
---

`migrate` no longer crashes when a new model stub can't be written (#37). If another program holds the file (EBUSY/EPERM on Windows) or the file is read-only, migrate warns `Did not fill app/models/<name>.ts from its migration: … could not be written: <code>` and goes on; the migration itself has already committed. The stub stays untouched, so the next `node strut migrate` fills it. Stubs are now written atomically (temporary file + rename, keeping the file's mode), like the inverse relations since 0.4.1, so a crash or a full disk never leaves half a model.
