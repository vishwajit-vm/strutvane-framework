---
'@strutvane/framework': minor
---

Add-ons can now add admin pages to `@strutvane/ui` without shipping any UI code (RFC-0016, framework part).

An add-on describes each page as a **screen entry**: an id, a title, a sidebar slot, a generic screen type (`table-timeline` for a newest-first table with filters, tabs, a detail panel and drill-down links; `widget-grid` for a grid of stat and chart widgets) and the JSON endpoints the page reads. It registers the entry in its provider's `boot()` with `app.make(ScreenRegistryToken).for('@acme/billing').add({ … })` (`ScreenRegistryToken` from `@strutvane/framework/core`, types in `/contracts`). The manifest at `/.well-known/strutvane.json` then lists the screens the signed-in user may see under a new `screens` member, with `screensVersion: 1`.

- **Deny by default.** Each screen names a permission (asked of the app's permission provider; with none installed it is denied), a `visible` check, or both. A screen with only a `visible` check must be for platform operators (`audience: 'platform'`); those are never shown to users acting in a tenant. A check that fails, answers something other than `true`, or takes longer than 250 ms hides that one screen and is logged at most once a minute. The permission and the check are never sent to the browser, and every endpoint still checks access itself.
- **Mistakes stop the boot, with a fix.** Endpoints must be paths on the same site (no other host, no `..`, no query string). Ids belong to the package that registers them (`registry.for('@strutvane/inspector')` can only add `inspector` and `inspector.*`). A duplicate id or path, a path that clashes with a resource page, the API or a route, a label key that no message catalog defines, or adding a screen after boot are reported with the package's name.
- **Translated per request.** Labels are message catalog keys (add the texts with `app.addMessages`), resolved in each request's language. They are always plain text: control and direction-changing characters are removed and lengths capped.
- **Install order never matters.** Screens are sorted by sidebar group, order and id, and links to screens the user can't see, or that aren't installed, are removed.
- **Sidebar links from `app.navigation` are served too**, as a `navigation` member: entries with a permission are shown when the permission provider allows them, entries without one to every signed-in user, and entries whose path leads off-site are dropped.
- **Additive.** `manifestVersion` stays `1`; an app without screens or sidebar links serves the manifest exactly as before, and older versions of `@strutvane/ui` ignore the new members.
