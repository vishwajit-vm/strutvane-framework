---
"@strutvane/framework": patch
---

Fix: trusted CSRF origins and exceptions in `config/session.ts` now work. The 0.5.0 notes told you to list a front end on another origin in `csrf.origins` in `config/session.ts`, but the application built in `bootstrap/app.ts` ignored that setting, so a single-page app listed there still got 419 `csrf_token_mismatch` on every signed-in write. Only `withMiddleware((m) => m.validateCsrfTokens({ origins }))` worked.

Now both places work and are merged, so you can use either:

```ts
// config/session.ts
export default defineConfig((env) => ({
  cookie: env.string('SESSION_COOKIE', 'my_app_session'),
  csrf: {
    origins: ['https://spa.example.com'], // front ends on another origin
    except: ['api/webhooks/*'], // callbacks a third party posts to
  },
}))
```

(make sure `config/index.ts` lists `session`), or in `bootstrap/app.ts`:

```ts
.withMiddleware((m) => m.validateCsrfTokens({ origins: ['https://spa.example.com'] }))
```

A listed origin still needs the CSRF token (`X-XSRF-TOKEN`); it only stops the `Origin` check from refusing it. If you use `@strutvane/auth`, list the same origin in `auth.trustedOrigins` too, so it can sign in.

The setting is checked at boot, like `validateCsrfTokens()`: an origin must be exactly `scheme://host[:port]`, so `*`, `null`, a path or a `user@` part stop the app with an `insecure_configuration` error that names `config('session.csrf')`. So do an unknown key (for example `origin` instead of `origins`), a value that isn't a list, and `csrf: false`: the application has no app-wide switch to turn CSRF off (it was silently ignored before); opt a route out with `.withoutMiddleware('csrf')` or list callback paths in `csrf.except` instead.
