# e-sweet-backend

Backend API for e'sweet: accounts, menu, orders, payments, referrals and notifications.

e'sweet is a single-location take-out food business. Customers order online for pickup or delivery, and staff enter walk-in orders at the counter. This service runs the whole flow from menu to kitchen to delivery.

## Stack

TypeScript (strict) · [Hono](https://hono.dev) on Cloudflare Workers · Postgres (Neon via Hyperdrive) · Drizzle ORM · Vitest

The API is served under `/api` on the website's own domain.

## Run locally in under 15 minutes

You need Node 22+ (see `.nvmrc`), npm, git and access to the e'sweet Neon project.

1. **Clone and install**

   ```sh
   git clone <repo-url> && cd <repo-folder>
   npm ci
   ```

2. **Create `.dev.vars`**

   ```sh
   cp .dev.vars.example .dev.vars
   ```

   In the Neon console, open the **`preview`** branch, click **Connect** and copy the **direct** (non-pooled) connection string. In `.dev.vars`:
   - `DATABASE_BRANCH=preview`
   - `DATABASE_URL=` the string you copied
   - `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=` the same string

   You can leave the other names empty until a task needs them. `.dev.vars` is git-ignored; never commit it or paste its values anywhere.

3. **Check the target, then migrate.** Every `drizzle-kit` command except `generate` prints its target first:

   ```sh
   npm run db:migrate
   # drizzle-kit target: Neon branch "preview", host ep-xxxx-xxxx.<region>.aws.neon.tech, database neondb (DATABASE_URL from .dev.vars)
   ```

   Check that the host starts with the endpoint ID shown for the `preview` branch in the Neon console. If it doesn't, press Ctrl+C and fix `.dev.vars`. If the line says `shell environment`, a `DATABASE_URL` in your shell is taking precedence over `.dev.vars`: unset it unless you meant it.

4. **Run the API**

   ```sh
   npm run dev
   ```

5. **Hit the health check.** Open <http://localhost:8787/api/health> or run `curl http://localhost:8787/api/health`. You should get `{"status":"ok"}`.

## Environments and databases

| Where it runs | Wrangler env | Neon branch | How it connects |
| --- | --- | --- | --- |
| Your machine (`npm run dev`) | none (top level) | `preview` | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in `.dev.vars` |
| Preview links | `preview` | `preview` | Hyperdrive config `<HYPERDRIVE_ID_PREVIEW>` |
| Staging | `staging` | `staging` | Hyperdrive config `<HYPERDRIVE_ID_STAGING>` |
| Production | `production` | `production` | Hyperdrive config `<HYPERDRIVE_ID_PRODUCTION>` |

Safeguards against using production data by accident:

- Local development never uses a deployed Hyperdrive config. `npm run dev` connects only to the string in `.dev.vars`, and Wrangler refuses to start if that string is missing. Don't run `wrangler dev --remote`.
- Production credentials never go in `.dev.vars`. Production connection strings live only in Neon and in the production Hyperdrive config.
- `drizzle-kit` commands (migrate, push, studio) print the branch and host before doing anything. They refuse when `DATABASE_BRANCH=production` unless `CONFIRM_PRODUCTION_DB=production` is also set for that one command. `DATABASE_BRANCH` is a label you set, so the host check in step 3 is the real verification.
- Always deploy with `--env preview|staging|production`. The top-level config uses a placeholder Hyperdrive ID, so a deploy without `--env` fails.

Setting up a Hyperdrive config (once per environment, from that branch's direct connection string): `npx wrangler hyperdrive create e-sweet-<env> --connection-string="..." --caching-disabled`. Turn caching off so that order status and sold-out flags are never read from a stale cache. Then put the returned ID in `wrangler.jsonc`. Hyperdrive IDs are not secret.

Secrets for deployed environments are set once per environment with `npx wrangler secret put <NAME> --env <env>`. The names are listed in `.dev.vars.example` under "Secrets for later tasks". Deployed environments don't need `DATABASE_*` or `CLOUDFLARE_HYPERDRIVE_*` secrets. Use Paystack test keys everywhere except production.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Run the Worker locally with Wrangler (reads `.dev.vars`) |
| `npm run lint` | ESLint + Prettier check |
| `npm run format` | Format all files with Prettier |
| `npm run typecheck` | TypeScript, no emit |
| `npm test` | Unit tests (Vitest) |
| `npm run db:generate` | Generate a migration from the schema |
| `npm run db:migrate` | Apply migrations |

## Project structure

```
src/
  index.ts          App entry: Hono app mounted under /api
  modules/          One folder per business area (orders, payments, catalog, ...)
                    Other modules may import only a module's index.ts
  http/             HTTP plumbing shared by routes (middleware, error handling)
  adapters/         Outside services (payments, SMS, email, storage)
  jobs/             Scheduled jobs (Workers cron triggers)
  shared/           Code with no module dependencies (money, time, ids)
tests/integration/  Tests that need a real database
db/migrations/      Generated by drizzle-kit; never edit a merged migration
db/seed/            Seed data for local development
```

## Contributing

1. Branch from `main` (`feat/...`, `fix/...` or `chore/...`).
2. Keep PRs small: one task, ideally under about 400 changed lines.
3. Run `npm run lint`, `npm run typecheck` and `npm test` before opening the PR.
4. Fill in the PR template, including the review checklist. Every PR into `main` is reviewed.

Secrets go in `.dev.vars` locally and in Wrangler secrets when deployed, never in the repo.
