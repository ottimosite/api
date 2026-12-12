# @ottimo/api

Public server-side package for Ottimo: Netlify Functions plus the services they call. This repo owns authentication/session lifecycle, billing and subscriptions, audit orchestration, AI explanations, share links, admin checks and contact messages. It does **not** own scoring or collection logic — those live in `@ottimo/engine` — and it does **not** own UI or page layout — those live in `@ottimo/components`.

The package is public. It is assembled into the single Netlify site together with the app, so cookies, session cookies and `/s/<token>` share links keep working across the app and API.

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

## Local development

This repo has no frontend and no standalone app server. It is developed either:

- through the Ottimo app: from `ottimo`, run `npm run dev`; the app assembles
  the functions in this repo into `.netlify/functions` and proxies them; or
- directly with the Netlify CLI in this repo, when you only need to exercise
  functions and have Supabase/environment configured.

Requires Node 24 (`>=24 <25`) and npm. Keep this checkout as `ottimo-split/api`
with `contracts` and `engine` as siblings, because its `file:` dependencies
point at `../contracts` and `../engine`.

```bash
npm install
npm run typecheck
npm test
```

The suite injects an in-memory repository and mocks external HTTP, so it runs
without live Supabase or Stripe credentials. For local Supabase work, start the
shared stack from the app (`npm run supabase -- start`) or from this repo with
the Supabase CLI, apply the migrations, and point `SUPABASE_URL`/keys at it.
`npm run test:db` from the app runs the pgTAP contracts; from this repo,
`npx supabase test db` runs the same contracts against the local stack.

Copy `.env.example` to `.env` when running functions outside the app. For
local development, the app's `.env` written by `npm run setup:local` is the
easiest source of Supabase/worker values; the API also needs `URL` set to the
public site origin for share links. Never commit `.env`.

Functions are thin adapters. The main groups are auth/session, audit start/status/
results/background worker/actions/shares, websites, account lifecycle, billing
and Stripe webhooks, AI explanations, admin users, contact messages and
onboarding. Services live beside them in `src/services`; database/storage and
Supabase tenant repositories are there, while scoring/collection lives in
`@ottimo/engine`.

### Environment variables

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

`npm run build` is an alias for typecheck. There is no bundle step: the app's
Netlify build bundles the functions directly.

## Tests

The suite covers function contracts (status codes, cookies, rate limits, caps, stale jobs, webhook signature handling, plan caps), service persistence and auth. The API suite is green at this commit: 50 files / 414 tests, including the 33-test security subset.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, Supabase/pgTAP workflow and pull-request rules. This repository is MIT licensed; see [LICENSE](LICENSE).

## Deployment

This repo is public and is deployed as part of the Ottimo Netlify site,
alongside the app build. The app's `prebuild` clones this repo at `api-rev.txt`,
installs dependencies and bundles its functions; this repo is not published to a
registry and has no separate Netlify site. Builds consume the pinned
`@ottimo/engine` and `@ottimo/contracts` commits; one site preserves the existing
auth cookie and share-link behaviour. Because the repo is public, cloning needs
no token; set `API_REPO_TOKEN` only if you restrict it to private again.

Set the environment variables above in the Netlify site (production only; branch
deploys/previews are off). The API's own `netlify.toml` declares the function
directory and the background worker's 300-second timeout. For the full local
workflow and deployment checklist, see the Ottimo app's
[local development workflow](../../ottimo/docs/local-development.md) and
[deployment](../../ottimo/docs/deployment.md) documentation, and
[supabase/README.md](supabase/README.md) for database work.