---
'@strutvane/framework': minor
---

Secret helpers for add-ons (RFC-0042 K1). `compareSecret(presented, expected)` (`/core`) compares a presented token in constant time (SHA-256 of both sides, then `timingSafeEqual`), and never matches an empty expected value, a non-string or an ill-formed string. `replaceEnvSecret(root, key, { bytes, create })` (`/devkit`) writes a new random secret over one `.env` key atomically, keeping every other byte, refusing a symbolic link, a non-regular or hard-linked `.env` (`unsafe_env_path`) and, unless `create: true`, a missing one; it never touches `.env.example` and never logs the value. `Encrypter.decryptStringWithKeyInfo()` returns `{ value, stale }`, where `stale` says a previous key opened the payload, reported only after the payload is authenticated. New devkit error codes `unsafe_env_path` and `env_write_failed`, with CLI messages.
