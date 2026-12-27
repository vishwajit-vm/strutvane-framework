---
"@strutvane/framework": patch
---

Log redaction: the URL-password rule also recognises a scheme of any length, and one glued to text that starts with a digit or a symbol (`1postgres://…`). A password holding `?`, `#`, a quote, `<`, `>` or a backtick is hidden too. It still runs in linear time. The debug page now uses the same rule.
