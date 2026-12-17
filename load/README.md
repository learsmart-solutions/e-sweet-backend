# Load tests (k6)

How much traffic the API takes before it slows down or fails, measured on a **throwaway copy**: its own Neon branch and its own Worker, `e-sweet-api-loadtest`.

**Never run these against the live site, staging or production.**
- e-sweet.ng and the admin app call staging until the production switch, so a test there is a test on real customers.
- The script refuses any `BASE_URL` except `localhost` and `e-sweet-api-loadtest.<subdomain>.workers.dev`.
- `load:seed` refuses any database that holds an account that isn't a load-test account.

[k6](https://grafana.com/docs/k6/latest/) is Grafana's open-source load tool. It runs JavaScript, but it isn't Node: install it on your machine (`winget install k6`, `brew install k6`); it is not an npm dependency.

## What it sends

`load/esweet.js` runs three kinds of traffic at the same time:

| Flow | What a virtual user does |
| --- | --- |
| `browse` | Opens the menu and the store status, waits 1 to 3 s, and 3 times in 10 asks for a quote. No sign-in. |
| `order` | A signed-in customer places a pickup order, then opens it and their order history. One order in 10 is sent twice with the same `Idempotency-Key`, as a double tap would be, and must come back as the same order (200). |
| `kitchen` | A staff screen polls the kitchen board every 3 s with `since`, as the staff app does (200 or 304). |

**Left out on purpose:**
- payment (it calls Paystack);
- sign-up, codes and password reset (they send email through Resend);
- anything that writes an audit row.

Orders stay unpaid. The 5-minute job expires them after 30 minutes without asking Paystack, since none reached checkout.

**Sign-in:** the API allows 20 sign-in attempts per IP every 15 minutes, by design. So `setup()` signs in `LOAD_SESSIONS` customers (8 by default) and one admin, and every buyer reuses those sessions. Two runs fit in one 15-minute window from one machine; a third fails at setup with 429. Wait, or lower `LOAD_SESSIONS`.

## Profiles

Pick one with `-e PROFILE=…`. The numbers are per minute.

| Profile | Shape | Length |
| --- | --- | --- |
| `smoke` | 60 visits, 12 orders, 1 screen. Checks the scripts and the setup work. | 30 s |
| `average` | A lunch rush: 300 visits and 12 orders, 3 screens. | 8 min |
| `spike` | 120 visits, jumping to 3,600 in 10 seconds (orders 6 → 180), held for a minute, then back. | 3.5 min |
| `stress` | Climbs through 600 → 1,500 → 3,000 → 6,000 visits (orders 30 → 300). Stops itself once more than 10% of requests have failed for a minute. | 13 min |
| `soak` | The average load for 30 minutes, to show slow leaks or connections piling up. | 30 min |

**Pass marks** (k6 marks each ✓ or ✗ at the end):
- under 1% failed requests (10% for stress);
- 99% of checks passing;
- no 429s;
- p95 under 500 ms for browse and the kitchen board, 800 ms for quotes and 1.5 s for the order flow.

A one-kitchen business needs `average` and `spike` to pass with room to spare. `stress` shows where the ceiling is.

## 1. Set up the throwaway copy (Cloudflare and Neon dashboards)

These steps handle connection strings and secrets, so you run them yourself. Nothing here touches staging or production.

1. **Neon branch.** Neon console → the e'sweet project → Branches → **New branch**:
   - name `load-test`, parent `staging`;
   - tick **Schema only** if it's offered;
   - give it the same compute size as production. The results only mean something at the size you will run.

   Then, on that branch, Databases → **New database** `esweet_load`. It starts empty, which `load:seed` checks.

   Copy two connection strings for `esweet_load`: the direct one (for the next steps) and the one Hyperdrive asks for.
2. **Hyperdrive.** Cloudflare dashboard → Hyperdrive → **Create**, named `esweet-load`, with the `esweet_load` connection string. Copy its ID. Using the dashboard keeps the connection string out of shell history.
3. **Database tables and test data** (PowerShell, in the repo):

   ```powershell
   $s = Read-Host -AsSecureString "load-test DATABASE_URL (direct, database esweet_load)"
   $env:DATABASE_URL = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
   $env:DATABASE_BRANCH = "load-test"
   npm run db:migrate
   $env:LOAD_TEST_PASSWORD = "<a throwaway password: 8+ characters, an uppercase letter, a symbol>"
   $env:LOAD_CUSTOMERS = "50"
   npm run load:seed
   Remove-Item Env:DATABASE_URL, Env:DATABASE_BRANCH; Remove-Variable s
   ```

   `load:seed` loads:
   - the sample menu;
   - a store open 24 hours a day, every day;
   - customers `customer0001@load.esweet.test` … with complete profiles;
   - `admin@load.esweet.test`, all with `LOAD_TEST_PASSWORD`.

   It's safe to run twice. Keep `LOAD_TEST_PASSWORD` set for step 5.
4. **The Worker:**

   ```powershell
   $env:LOAD_HYPERDRIVE_ID = "<the Hyperdrive ID>"
   npm run load:config          # writes wrangler.loadtest.json (git-ignored)
   npx wrangler secret put BETTER_AUTH_SECRET -c wrangler.loadtest.json   # any random 32+ characters
   npx wrangler secret put RESEND_API_KEY -c wrangler.loadtest.json       # a dummy: re_ and any letters
   npx wrangler secret put PAYSTACK_SECRET_KEY -c wrangler.loadtest.json  # a dummy: sk_test_ and 20+ letters or digits
   npx wrangler deploy -c wrangler.loadtest.json
   ```

   - The first `secret put` offers to create the Worker: say yes.
   - Use **dummy** Resend and Paystack keys, never the real ones, so nothing can reach a customer's inbox or Paystack.
   - The Worker is the staging setup with its own name, database and secrets, and the same crons.
   - Check it: `https://e-sweet-api-loadtest.<subdomain>.workers.dev/api/health` returns `{"status":"ok"}`.

## 2. Run

```powershell
$env:BASE_URL = "https://e-sweet-api-loadtest.<subdomain>.workers.dev"
# LOAD_TEST_PASSWORD still set from step 3
k6 run -e PROFILE=smoke load/esweet.js
$env:K6_WEB_DASHBOARD = "true"; $env:K6_WEB_DASHBOARD_EXPORT = "load/results/average.html"
k6 run -e PROFILE=average load/esweet.js
```

- Run `smoke` first, then `average`, `spike`, `stress` and `soak`, changing the export file name each time.
- `K6_WEB_DASHBOARD` shows live charts at http://localhost:5665 and saves an HTML report. `load/results/` is git-ignored.
- **While it runs, watch the other side:**
  - Neon → the `load-test` branch → Monitoring: CPU, connections;
  - Cloudflare → Workers → `e-sweet-api-loadtest` → Metrics (errors, CPU time) and Logs;
  - Hyperdrive → `esweet-load` → Metrics.
- **Things that usually give first:**
  - Neon CPU, or its connection limit (5xx, with `connection` in the Worker logs);
  - Worker CPU time (error 1102), mostly from Argon2id at sign-in;
  - row locks under many orders at once (the order flow's p95 climbs while browse stays flat).

### From several places and IP addresses (Grafana Cloud k6)

From one machine, every request comes from one IP and one network path. Grafana Cloud k6 runs the same script from its load zones, each with its own IP addresses:

```powershell
k6 cloud login --token <your Grafana Cloud k6 token>
k6 cloud run -e PROFILE=average -e BASE_URL=$env:BASE_URL -e LOAD_TEST_PASSWORD=$env:LOAD_TEST_PASSWORD -e LOAD_ZONES="amazon:de:frankfurt,amazon:gb:london" load/esweet.js
```

- `LOAD_ZONES` is a comma-separated list of load zones, sharing the traffic equally. Pick the ones closest to Nigeria from Grafana's list.
- Pass every value with `-e`: cloud runs don't see your local environment. That means the throwaway password is sent to Grafana Cloud, which is fine because it only opens the throwaway accounts.
- The free tier has a monthly allowance of virtual-user hours, so check it before running `soak` or `stress` in the cloud.

### Trying the scripts locally

Use a local Postgres database. `npm run dev` uses your `dev-<name>` Neon branch, which `load:seed` refuses if it holds anyone else.
1. Create a local database.
2. Run `db:migrate` and `load:seed` against it, with `DATABASE_BRANCH=load-local`.
3. Start `npx wrangler dev --env-file <a vars file pointing Hyperdrive at it> --port 8799`.
4. Run with `BASE_URL=http://127.0.0.1:8799`.

Local timings say nothing about Cloudflare or Neon; this only checks that the scripts work.

## 3. Clean up

```powershell
npx wrangler delete -c wrangler.loadtest.json
Remove-Item wrangler.loadtest.json
```

Then delete the `esweet-load` Hyperdrive config in the Cloudflare dashboard, and the `load-test` branch in Neon, which also removes its compute.
