---
"@strutvane/framework": patch
---

Messages: `formatMessage` (and so `messages.format()`, package messages and notification text) parses templates in linear time with depth limits. The parser decides each `{` once instead of re-reading text after a malformed argument, so a template costs the same whether it is valid or broken, at any nesting. The limits are unchanged and now documented: plurals nest at most 8 levels (a deeper `{` stays literal) and templates longer than 10,000 characters are returned unchanged; both report `malformed: true`. Output is identical to before for every template (the previous parser is kept in the tests and compared on fixed and random templates). Rendering also builds the locale's number format and plural rules once per call instead of once per number.
