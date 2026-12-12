---
"@strutvane/framework": patch
---

A foreign key to `users` (or another internal table), such as `posts.author_id`, is now consistent everywhere. As before (RFC-0009 §2), `users` is never included through the generated API, so `?include=author` stays refused. But the admin form no longer gets a relation picker with nothing to pick from: the manifest describes the field as a plain integer, with no `relation-picker` widget. `node strut migrate` no longer warns on every run that `Post.author()` "can't be included", a method it wrote itself. It says once, when it writes the method, that `author()` works in code (`await post.author().first()`) but can't be included through the generated API, and that the form shows `author_id` as a number.
