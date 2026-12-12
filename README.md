# @ottimo/api

Private server-side package for Ottimo: Netlify Functions plus the services they call. This repo owns authentication/session lifecycle, billing and subscriptions, audit orchestration, AI explanations, share links, admin checks and contact messages. It does **not** own scoring or collection logic — those live in `@ottimo/engine` — and it does **not** own UI or page layout — those live in `@ottimo/components`.

The package is deliberately private. It is assembled into the single Netlify site together with the public app, so cookies, session cookies and `/s/<token>` share links keep working across the app and API.

## Layout

```
netlify/functions/*.mts   thin HTTP adapters: auth, audits, websites, billing, AI, admin, contact
src/services/*.ts         database/storage, auth, billing, AI, audit orchestration, Stripe
supabase/migrations/      SQL schema and security policies
tests/functions/*.mts     function-level tests with injected storage/fetch
tests/services/*.test.ts  service-level tests
```

Rules that keep this package honest:

- No React, no browser APIs, no client-only code.
- `@ottimo/engine` is the only scoring/collection dependency. The engine has no Supabase, Netlify or secret dependencies.
- `@ottimo/contracts` supplies shared domain types and plan facts; functions do not re-declare plan pricing or audit shapes.
- Credentials and endpoints come from environment variables only. No keys, tokens or webhook secrets are committed.
- Secrets are server-only. The browser only ever sees the Supabase publishable key and the app's own session cookie.

## Local setup

Requires Node 24.x (the engines field is `>=24 <25`).

```bash
npm install
```

Copy `.env.example` to `.env` and fill in values. For tests you do not need a live Supabase or Stripe account: the suite injects an in-memory repository and mocks external HTTP, so it runs offline.

To run against the real backend, start a local Supabase stack, apply the migrations, and point the variables at it. Netlify Functions are plain ESM functions; `netlify dev` (installed with the Netlify CLI) can serve them locally, and the app's dev server can call them through the `/api` proxy or a separate API origin configured in the app.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL. |
| `SUPABASE_PUBLISHABLE_KEY` | Public key used by functions that act on the caller's session. |
| `SUPABASE_SECRET_KEY` | Server-only key for privileged operations. Never expose this to the browser. |
| `OTTIMO_AUDIT_WORKER_SECRET` | Shared secret between the public audit-start function and the background worker function. |
| `URL` | Public site URL used when building share links and returning absolute URLs. Netlify normally supplies this. |
| `OPENROUTER_API_KEY` | OpenRouter key for AI explanations. |
| `OPENROUTER_MODEL` | Optional model override (default `openai/gpt-4o-mini`). |
| `STRIPE_SECRET_KEY` | Stripe secret key for checkout/portal/subscriptions. |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret. |
| `STRIPE_PRICE_IMPROVE` | Stripe price id for the Improve plan. |
| `STRIPE_PRICE_PARTNER` | Stripe price id for the Partner plan. |

`.env.example` lists every variable with empty values. Commit `.env.example`, never `.env`.

## Scripts

```bash
npm run typecheck   # tsc --noEmit over functions, services and tests
npm test            # all unit/function tests (50 files, 414 tests as of this split)
npm run test:security  # auth/persistence security subset (33 tests)
```

`npm run build` is an alias for typecheck. There is no bundle step: Netlify bundles the functions directly.

## Tests

The suite covers function contracts (status codes, cookies, rate limits, caps, stale jobs, webhook signature handling, plan caps), service persistence and auth. The API suite is green at this commit: 50 files / 414 tests, including the 33-test security subset.

## Deployment

This repo is private and is deployed as part of the Ottimo Netlify site, alongside the app build. Builds consume the pinned `@ottimo/engine` and `@ottimo/contracts` commits; one site preserves the existing auth cookie and share-link behaviour. Publishing this package to a registry is out of scope unless the app and API are deployed separately.