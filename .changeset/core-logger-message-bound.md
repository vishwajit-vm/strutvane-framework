---
"@strutvane/framework": patch
---

Core's fallback logger keeps at most 8 KiB of a log message, like its string values: a longer message is redacted, then cut, with a note saying how many characters were dropped. Redaction reads a bounded window, so a very large message stays cheap.
