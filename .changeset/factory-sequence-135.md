---
"@strutvane/framework": patch
---

Factories no longer repeat their `sequence` numbers (#135). A definition's sequence now counts for the whole process instead of restarting on every `create()`, and its first number is above the rows already in the table, so a second seeder, a nested factory chain (ProductDetail → Product → Category) and a second `db:seed` no longer collide on the slugs, e-mails and other unique values the generated factories make from it. `raw()` previews the next numbers without using them up.

Generated factories leave out a slug made `.from()` another column (the ORM already makes it unique, `smart-home-2`), and a `name` column outside person tables (`users`, `customers`, …) gets two words instead of a person's name. Factories `migrate` generated earlier are left as they are; the sequence fix alone stops their collisions.

A seeder that stops inside a factory now names the chain that was running: `ProductDetailSeeder → ProductDetailFactory → CategoryFactory stopped: …`.
