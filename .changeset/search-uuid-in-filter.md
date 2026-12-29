---
'@strutvane/framework': patch
---

List search and the `in` filter work as documented (A-03 #125, A-11 #132).

- **`?search=` on PostgreSQL no longer answers 500 for a table with a uuid column.** PostgreSQL defines `lower()` for `text` only, so `lower("public_id")` failed with 42883 and the admin search box broke. The ORM now folds every searched column through `foldedText()`, which casts it to text on PostgreSQL first. The same fix covers `contains` and `startsWith` filters (`whereContains`, `whereStartsWith`) on such columns. MySQL, MariaDB and SQLite are unchanged.
- **`filter[field][in]` takes a list the way people write it.** Repeating the key still works (`filter[status][in]=draft&filter[status][in]=sent`, safe for values with commas). Two more forms are now accepted. The array form `filter[status][in][]=…` is one. The other is a single comma-separated value (`filter[status][in]=draft,sent`), for fields whose values can never hold a comma: numbers, ids, uuids, booleans, and enums none of whose options has one. On free-text columns a comma stays part of the value, and an empty item (`draft,,sent`) is refused.
