# e-sweet-backend

Backend API for e'sweet: customer and staff sign-in, menu, checkout, orders, payments, the kitchen board, receipts, emails and the owner's reports.

e'sweet is a single-location take-out food business in Nigeria (one kitchen). Customers order on the website for pickup or delivery and pay online with Paystack; staff enter walk-in orders at the counter. A chef accepts each order and marks it ready, and in-house drivers deliver. This service runs the whole flow from menu to kitchen to delivery. Two frontends call it: the customer site (`e-sweet`) and the staff admin (`esweet_admin`).

## Start here (new to the project?)

Read in this order. An afternoon is enough to be productive.

1. **This README**: run it locally, the environments, deploying to staging, the scripts, and [How to do common tasks](#how-to-do-common-tasks).
2. **[HANDOVER.md](HANDOVER.md)**: what each module does, what is live, what is in flight and what is not built yet. Start there before picking up work.
3. **[RUNBOOK.md](RUNBOOK.md)**: production set-up, launch, and what to do when something goes wrong.
4. **The API itself**: run `npm run dev` and open <http://localhost:8787/api/docs> (Swagger UI). `openapi.json` in the repo is the same contract, and the frontends build against it.
5. **The rules the code keeps** (in [HANDOVER.md](HANDOVER.md#6-rules-the-code-keeps)): money in integer kobo, the server prices everything, order status changes only through `orders.transition()`, no outside call inside a transaction, no personal data in logs.

Your first day, in order: get access (GitHub repo, Cloudflare account, Neon project, and Paystack/Resend dashboards if you deploy), follow [Run locally](#run-locally-in-under-15-minutes), run the unit tests (`npm test`), set up the [integration tests](#integration-tests), then read one module end to end (`src/modules/checkout` is the smallest complete one).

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

2. **Create your own database branch.** In the Neon console, create a branch named `dev-<your-name>` (e.g. `dev-ola`) from **`preview`**. Each developer has their own, so your migrations never change what preview links see.

3. **Create `.dev.vars`**

   ```sh
   cp .dev.vars.example .dev.vars
   ```

   On your `dev-<your-name>` branch, click **Connect** and copy the **direct** (non-pooled) connection string. In `.dev.vars`:
   - `DATABASE_BRANCH=dev-<your-name>`
   - `DATABASE_URL=` the string you copied
   - `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=` the same string

   `.dev.vars` is git-ignored; never commit it or paste its values anywhere.

4. **Check the target without touching the database**

   ```sh
   npm run db:check
   # drizzle-kit target: Neon branch "dev-ola", host ep-xxxx-xxxx.<region>.aws.neon.tech, database neondb (from .dev.vars)
   ```

   `check` never connects to the database; it only reads the local migration files. Compare the host with the endpoint ID that the Neon console shows for your `dev-<your-name>` branch. If they don't match, fix `.dev.vars` before going on. If the line says `shell environment`, `DATABASE_URL` and `DATABASE_BRANCH` are set in your shell and override `.dev.vars`: unset them unless you meant it.

5. **Migrate**

   ```sh
   npm run db:migrate
   ```

   To start again from a clean copy of `preview`, reset your branch from its parent in the Neon console.

6. **Run the API**

   ```sh
   npm run dev
   ```

7. **Hit the health check.** Open <http://localhost:8787/api/health> or run `curl http://localhost:8787/api/health`. You should get `{"status":"ok"}`.

   To check the database connection too, open <http://localhost:8787/api/health/db>: `{"status":"ok"}`, or `{"status":"not ok"}` with a 503 if the database can't be reached. This check only exists locally and on staging; everywhere else it returns 404.

## Environments and databases

| Where it runs | Wrangler env | Neon branch | How it connects | Migrated from |
| --- | --- | --- | --- | --- |
| Your machine (`npm run dev`) | none (top level) | `dev-<your-name>`, from `preview` | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in `.dev.vars` | your working branch |
| Preview links | `preview` | `preview` | Hyperdrive config `<HYPERDRIVE_ID_PREVIEW>` | merged code only |
| Staging | `staging` | `staging` | Hyperdrive config `e-sweet-staging` (`0ec8d028377749bbbb49ddd184a6ad75`) | merged code only |
| Production | `production` | `production` | Hyperdrive config `<HYPERDRIVE_ID_PRODUCTION>` | merged code only |

Safeguards against using production data by accident:

- **Local dev never uses a deployed Hyperdrive config.** `npm run dev` connects only to the string in `.dev.vars`, and Wrangler refuses to start if that string is missing. Don't run `wrangler dev --remote`.
- **No production credentials in `.dev.vars`.** Production connection strings live only in Neon and in the production Hyperdrive config.
- **The migration guard checks the database itself, not just its label.** `db/target.ts` holds the production Neon endpoint ID (used by `drizzle.config.ts`, the seed and `admin:create`), which isn't secret. Any database command whose host starts with it, or whose `DATABASE_BRANCH` is `production`, is refused unless `CONFIRM_PRODUCTION_DB=production` is set for that one command. Commands are also refused when `DATABASE_URL` and `DATABASE_BRANCH` come from different places (one from the shell, one from `.dev.vars`). Any non-production branch name is accepted.
- **The Worker sees only the secrets listed in `wrangler.jsonc` under `secrets.required`.** The local database settings in `.dev.vars` stay with local tools. Worker code reaches the database only through `c.env.HYPERDRIVE.connectionString`, which behaves the same locally and when deployed.
- **Always deploy with `--env preview|staging|production`.** Without `--env`, Wrangler only warns ("no target environment was specified") and carries on. The top-level Hyperdrive ID is a placeholder that should make the deploy fail, but this is not yet verified.

Setting up a Hyperdrive config (once per environment, from that branch's direct connection string): `npx wrangler hyperdrive create e-sweet-<env> --connection-string="..." --caching-disabled`. Turn caching off so that order status and sold-out flags are never read from a stale cache. Then put the returned ID in `wrangler.jsonc` and run `npm run types`. Hyperdrive IDs are not secret.

Secrets for deployed environments are set once per environment with `npx wrangler secret put <NAME> --env <env>`. Note that `secret put` deploys a new version of that environment's Worker straight away. Each task that needs a secret adds its name to `secrets.required` in `wrangler.jsonc` (top level and every env) and to `.dev.vars.example`. Once a name is in `secrets.required`, `wrangler deploy` for an environment fails until that secret is set there, so set it before the first deploy. Deployed environments don't need `DATABASE_*` or `CLOUDFLARE_HYPERDRIVE_*`. Use test keys everywhere except production.

## Deploy to staging

Staging runs merged code only: deploy from an up-to-date `main`, never from a feature branch. Nothing here touches production. Commands are for Git Bash; `read -rs` takes a pasted value without showing it or saving it in your shell history. Never paste a connection string into a command line, a commit, a PR or a chat.

**Once, before the first deploy** (steps 2 and 3 are done for staging; kept for the other environments)

1. `npx wrangler login`, then `npx wrangler whoami`: it must show the e'sweet Cloudflare account.
2. The production Neon endpoint ID lives in `db/target.ts` (`PRODUCTION_ENDPOINT_ID`), shared by drizzle-kit, the seed and `admin:create`. Change it only if the production database is ever replaced.
3. Create the staging Hyperdrive config from the Neon `staging` branch's **direct** (non-pooled) connection string:

   ```sh
   read -rs STAGING_DB_URL   # paste, press Enter; nothing is shown
   npx wrangler hyperdrive create e-sweet-staging --connection-string="$STAGING_DB_URL" --caching-disabled
   ```

   Put the returned ID in `wrangler.jsonc` under `env.staging`, run `npm run types`, and commit both through a PR. (Or create the config in the Cloudflare dashboard, which keeps the string off your command line entirely.)
4. Check the config points at staging: `npx wrangler hyperdrive get <id>`. Its origin host must start with the `staging` branch's endpoint ID in the Neon console.

**Each deploy**

```sh
git switch main && git pull
npm ci && npm run lint && npm run typecheck && npm test

# Migrations: both values from the shell, so the guard accepts them
export DATABASE_BRANCH=staging
read -rs DATABASE_URL && export DATABASE_URL   # staging direct string
npm run db:check      # must print: Neon branch "staging", host ep-<staging endpoint>…; stop if not
npm run db:migrate
unset DATABASE_URL DATABASE_BRANCH STAGING_DB_URL

npm run deploy:staging
```

Secrets: every name in `secrets.required` in `wrangler.jsonc` (today `BETTER_AUTH_SECRET`, `RESEND_API_KEY` and `PAYSTACK_SECRET_KEY`). When a task adds a name, set it with `npx wrangler secret put <NAME> --env staging` before deploying; deploys fail until every listed secret is set, and `secret put` itself deploys a new version. Create the Resend key with "Sending access" only, limited to the `mail.e-sweet.ng` domain, so a leaked key can send code emails and nothing else. Staging and preview take Paystack's **test** secret key; the Worker refuses a live key there. In the Paystack dashboard (Settings → API Keys & Webhooks), set the test webhook URL to `https://<staging site>/api/payments/paystack/webhook`.

Email addresses are plain vars in `wrangler.jsonc`, per environment: `EMAIL_FROM` and `EMAIL_REPLY_TO` for every email, `ALERT_EMAIL` for payment alerts to support, and `OWNER_REPORT_EMAIL` for the owner's daily report (one address, or several comma-separated). The daily job queues yesterday's report at 03:30 Lagos; outside production its subject starts with `[staging]` or `[preview]`.

**Is this staging?**

- The deploy output names the Worker `e-sweet-api-staging` and lists `APP_ENV ("staging")` and the staging Hyperdrive ID.
- `curl -i https://e-sweet-api-staging.<subdomain>.workers.dev/api/health` returns `{"status":"ok"}`.
- `curl -i https://e-sweet-api-staging.<subdomain>.workers.dev/api/health/db` returns `{"status":"ok"}`. This check is switched off (404) everywhere except staging and local, so a 200 here can't be production.

**Rollback**

- Worker: `npx wrangler deployments list --env staging`, then `npx wrangler rollback --env staging`. This doesn't touch the database. After the very first deploy there is nothing to roll back to; `npx wrangler delete --env staging` removes the staging Worker instead.
- Database: drizzle migrations only go forward. To undo one on staging, restore the `staging` branch to a point in time before it, or reset it from its parent, in the Neon console; then fix the migration in a new PR.
- Hyperdrive: `npx wrangler hyperdrive delete <id>` and create it again.

## Deploy to production

Follow [RUNBOOK.md](RUNBOOK.md); the production switch is also summed up in [HANDOVER.md](HANDOVER.md#3-whats-live). `npm run deploy:production` refuses to run while `env.production` in `wrangler.jsonc` still holds a `<PLACEHOLDER>`, or from anything but a clean `main` at `origin/main`.

## Online payments (Paystack)

1. The site calls `POST /api/orders/{code}/pay` and sends the customer to the `authorizationUrl` it gets back.
2. After paying, Paystack sends the customer to **`/orders/{code}`** on the site they paid from, adding `?trxref=<reference>&reference=<reference>`. The customer app owns that page.
3. That page calls `GET /api/orders/{code}/payment` every 2–3 seconds, for up to about a minute, until `orderStatus` leaves `awaiting_payment`, and shows "Confirming your payment…" meanwhile. The query parameters are for display only: the order is paid only when Paystack confirms it to the server (webhook, then Verify).
4. Unpaid orders expire 30 minutes after checkout started (or after they were placed, if checkout never started). A charge Paystack still reports in flight (bank transfer, USSD) is given up to 2 hours.

The customer pays Paystack's fee: turn on "customer pays fees" in the Paystack dashboard, test and live.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Run the Worker locally with Wrangler (reads `.dev.vars`) |
| `npm run lint` | ESLint + Prettier check |
| `npm run format` | Format all files with Prettier |
| `npm run typecheck` | TypeScript, no emit |
| `npm run types` | Regenerate `worker-configuration.d.ts` (Worker bindings) after changing `wrangler.jsonc` |
| `npm test` | Unit tests (Vitest), `src/` and `db/`; no database needed |
| `npm run test:int` | Integration tests against a local Postgres (see below) |
| `npm run openapi` | Regenerate `openapi.json` after changing a route; commit it with the change |
| `npm run db:generate` | Generate a migration from the schema |
| `npm run db:check` | Print the target database and check migrations, without connecting |
| `npm run db:migrate` | Apply migrations |
| `npm run db:seed` | Load the sample menu and store settings (never production; safe to run twice) |
| `npm run deps:check` | Check module boundaries and layers (dependency-cruiser); CI runs it |
| `npm run deploy:staging` | Deploy to staging (`wrangler deploy --env staging`) |
| `npm run deploy:production` | Deploy to production; refuses placeholders and anything but a clean, up-to-date `main` (see RUNBOOK) |
| `npm run admin:create` | Create a staff admin in the target database (see below) |

### Create a staff admin

Admins are made only by this script; there is no endpoint for it. Other staff join by an admin's invite (`POST /api/staff/invites`, then `POST /api/staff/invites/accept`). Run it in Git Bash in a real terminal: it asks for email, name and password (the password is not shown), and refuses to read from a pipe.

```sh
export DATABASE_BRANCH=staging
read -rs DATABASE_URL && export DATABASE_URL   # the branch's direct string
npm run admin:create   # prints the target first; Ctrl+C if it is not the one you meant
unset DATABASE_URL DATABASE_BRANCH
```

It applies the same guard as drizzle-kit: both values from the shell or both from `.dev.vars`, and production only with `CONFIRM_PRODUCTION_DB=production` for that one command.

### Integration tests

They need `DATABASE_URL` in the shell, pointing at a local Postgres 17 database whose name ends in `_test`. Anything else is refused, because some tests commit and truncate. `.dev.vars` is not read. One way:

```
createdb -U postgres esweet_test
# .dev.vars.test (git-ignored): DATABASE_URL=postgres://postgres:<password>@localhost:5432/esweet_test
set -a; . ./.dev.vars.test; set +a; npm run test:int     # Git Bash
```

Migrations are applied on the first connection. Most test files drive the real app and commit for real, then clean up their own tables; a few (`tx.test.ts` and similar) run inside a transaction that is always rolled back. Files run one at a time, never in parallel. In CI the database is a `postgres:17` service container.

Tips:
- Use a separate `_test` database per worktree or branch you test in parallel (e.g. `esweet_menu_test`): tests truncate tables, so two runs on one database break each other.
- A newly created test database also needs `DATABASE_BRANCH` set when you run `npm run db:migrate` by hand (any non-production name, e.g. `DATABASE_BRANCH=local-test`).
- Password hashing is deliberately slow (Argon2id). If a suite times out in `beforeAll` on a slow machine, it is the machine; CI is the reference.
- To run one file: `npx vitest run --project integration tests/integration/orders.test.ts`.

API docs: `/api/docs` (Swagger UI) and `/api/openapi.json` are served when `APP_ENV` is `local`, `preview` or `staging`, and answer 404 in production.

## Project structure

```
src/
  index.ts          App entry: Hono app mounted under /api, every module's routes, the cron handler
  modules/          One folder per business area (orders, payments, catalog, ...)
                    Other modules may import only a module's index.ts
  http/             HTTP plumbing shared by routes (request id, CSRF, error handler, db handle, OpenAPI)
  adapters/         Outside services (Paystack, Resend email), each behind an interface its module defines
  jobs/             Scheduled jobs (Workers cron triggers); they only call module functions
  shared/           Code with no module dependencies (money, time, errors, logger, config, db, tx)
tests/integration/  Tests that need a real database
db/migrations/      Generated by drizzle-kit; never edit a merged migration
db/seed/            Seed data for local development
docs/research/      Design notes for the parts built from scratch (transactions, errors and audit, auth, plate options)
scripts/            openapi, admin:create, the production deploy guard
```

Inside a module, every feature has the same layers, in these files:

| File | Layer | Holds |
| --- | --- | --- |
| `routes.ts` | Controller | Parse the request with the schemas, call **one** service function, return JSON. No rules. |
| `schemas.ts` | DTOs | Zod request and response shapes (camelCase); these generate the OpenAPI file. |
| `service.ts` | Service | Every business rule. Takes a `tx` so one action can span modules in one transaction. |
| `repo.ts` | Repository | The only SQL for the module's tables. |
| `tables.ts` | Entity | Drizzle table definitions; `npm run db:generate` turns changes into a migration. |
| `index.ts` | Public surface | What other modules and `src/index.ts` may import. |

A module with several features splits into one folder per feature (e.g. `identity/staff`, `identity/customer`, `identity/common`). `npm run deps:check` fails if a route imports a repo, a repo imports a service, or a module reaches into another module's files.

## How to do common tasks

**Add or change an endpoint**
1. Shapes in the module's `schemas.ts` (every input validated with Zod; prices and totals are never read from a client).
2. The rule in `service.ts`; SQL in `repo.ts`.
3. The route in `routes.ts` with `createRoute` (success and error responses, auth, tags), mounted in `src/index.ts` if the module is new. Staff routes use `requireStaff()` and `requireRole(...)`; customer routes `requireCustomer()`; writes from browsers go through `csrf()`.
4. Errors: throw `AppError('<CODE>', { field, message })`. New codes go in `src/shared/errors.ts` with their HTTP status and a default message (and in `errors.test.ts`).
5. Tests: unit tests next to the code for pure rules; an integration test in `tests/integration/` for anything that touches the database or HTTP. For money, order status, permissions or idempotency, write the failing tests first.
6. `npm run openapi` and commit `openapi.json`.

**Change a table**
1. Edit the module's `tables.ts`.
2. `npm run db:generate -- --name <what_changed>`, then read the SQL. drizzle-kit sometimes orders statements so Postgres refuses them (e.g. a foreign key before the key it points at); fix the order by hand before merging.
3. Try it on a database that already has rows, not only an empty one.
4. Never edit a migration that is merged. Two open PRs that both add a migration get the same number: the second to merge regenerates its own.
5. Say in the PR what the migration changes, whether old and new code can run side by side, and how to roll it back.

**Admin change**: anything staff change (menu, prices, settings, roles) writes an `audit_log` row in the same transaction (`audit.record(tx, …)`); see the catalog admin functions for the pattern.

**Add a scheduled job**: write the job as a module function that is safe to run twice, add it to the right schedule in `src/jobs/scheduled.ts`, and if it needs a new schedule, add the cron to `wrangler.jsonc` (`triggers.crons`) too.

**Add a secret**: add the name to `secrets.required` in `wrangler.jsonc` (top level and every env) and to `.dev.vars.example`, read it through `src/shared/config.ts`, and set it in every environment with `npx wrangler secret put <NAME> --env <env>` *before* the next deploy (deploys fail until it is set). Never put the value in code, tests, commits or chat.

**Send an email**: write to the outbox in the same transaction as the change that causes it (see `src/modules/notifications`); the every-minute job sends it. Never call Resend or Paystack while a transaction is open.

**Seed menu data locally**: `npm run db:seed` loads the sample menu and store settings (safe to run twice; never production).

## Contributing

1. Branch from `main` (`feat/...`, `fix/...` or `chore/...`).
2. Keep PRs small: one task, ideally under about 400 changed lines. Split bigger work into PRs that each leave `main` working.
3. Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run deps:check` and `npm run test:int` before opening the PR, and `npm run openapi` if a route changed.
4. Fill in the PR template, including the review checklist. Paste real check output; say plainly what you did not run. Every PR into `main` is reviewed.
5. After merging, deploy to staging from `main` (see above) and try the change there before it goes to production.

Secrets go in `.dev.vars` locally and in Wrangler secrets when deployed, never in the repo.
