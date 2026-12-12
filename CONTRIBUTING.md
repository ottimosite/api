# Contributing to @ottimo/api

This repository owns the Netlify Functions, server services and Supabase
migrations/tests for Ottimo. It does not own scoring or collection logic
(`@ottimo/engine`) or UI/layout (`@ottimo/components`).

## Local setup

Keep the public checkouts in the sibling layout:

```text
source/
  ottimo/
  ottimo-split/
    api/
    contracts/
    engine/
    components/
```

The API's `file:` dependencies point at `../contracts` and `../engine`. Install
from the API directory:

```bash
npm install
npm run typecheck
npm test
npm run test:security
```

For local Supabase work, start the shared stack from the app
(`npm run supabase -- start`) or from this repo with the Supabase CLI, apply the
migrations, and point `SUPABASE_URL`/keys at it. `npx supabase test db` runs the
pgTAP contracts; the app's `npm run test:db` runs the same contracts through
its wrapper.

Copy `.env.example` to `.env` when running functions outside the app. Never
commit `.env`, real keys, tokens or webhook secrets. Local development must use
the local Supabase stack, not hosted credentials.

## Pull requests

A change is ready when typecheck and the full suite pass, and the PR explains
what behavior changed, which security boundary was affected, and how it was
tested. Database schema changes must update the migration and its pgTAP
contracts together. Keep function adapters thin and put logic in `src/services`.
Do not commit production credentials or add a separate Netlify site.

Documentation changes go through the same branch → PR → CI flow. Update the API
README and the app's local-development/deployment docs when commands, environment
variables, pins or deployment behavior change.

## License

This package is MIT licensed. See `LICENSE`. By contributing, you agree that
your contributions are licensed under the same MIT license.