# e'sweet API: launch and operations runbook

For whoever deploys or is on call. Commands are for PowerShell, run in the repository folder. Never paste a secret or a connection string into a command line, a chat or a commit: each step below asks for them at a hidden prompt.

To read a secret into the session without showing or saving it:

```powershell
$s = Read-Host -AsSecureString "value"
$plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
```

## 1. Before launch day

| What | Who | Done when |
| --- | --- | --- |
| Staging passes the full run in section 3 | Backend | Every step works with Paystack test cards |
| Paystack business account activated, live keys available | Owner / lead | Live secret key in hand |
| Paystack dashboard (live): webhook URL `https://<site>/api/payments/paystack/webhook`, "customer pays fees" on | Lead | Saved in the dashboard |
| Resend: `mail.e-sweet.ng` verified; a production key with "Sending access" only | Lead | Key in hand |
| The Google OAuth client (the same client ID as staging) lists `https://e-sweet.ng` as an authorised JavaScript origin | Lead | Saved in Google Cloud |
| `/api/*` on the live site reaches the production Worker: a service binding in the `e-sweet` and `esweet_admin` Workers forwards `/api/*` to `e-sweet-api-production` with the original URL and headers, tried on a preview link first | Backend (needs access to those two repos) | `https://e-sweet.ng/api/health` answers `{"status":"ok"}` |
| The production Hyperdrive ID in `env.production` of `wrangler.jsonc` (2a), merged. The other production values are in: the staging Google client ID, `EMAIL_FROM` `e'sweet <codes@mail.e-sweet.ng>`, `EMAIL_REPLY_TO` `support@e-sweet.ng` | Backend | `npm run deploy:production` stops complaining about placeholders |
| The real menu, prices, fees and opening hours written down | Owner | Ready to enter in the admin screen |

## 2. Production set-up (once)

**a. Hyperdrive.** In the Cloudflare dashboard (Workers → Hyperdrive → Create), name `e-sweet-production`, from the Neon `production` branch's **direct** (non-pooled) connection string, with **caching disabled**. Put its ID in `wrangler.jsonc` under `env.production`, run `npm run types`, and merge both through a PR. Check it with `npx wrangler hyperdrive get <id>`: the origin host must start with `ep-cold-brook-bjvorahe` (the production endpoint in `db/target.ts`).

**b. Secrets.** Each command prompts for the value.

```powershell
npx wrangler secret put BETTER_AUTH_SECRET --env production    # a new random value, never staging's
npx wrangler secret put RESEND_API_KEY --env production       # for now the staging key (agreed 17 Dec); its own key later
npx wrangler secret put PAYSTACK_SECRET_KEY --env production   # sk_live_…; the Worker refuses a test key here
```

The first `secret put` creates the `e-sweet-api-production` Worker if it doesn't exist; answer **yes** for production only.

## 3. Launch day

**a. Staging run** (if anything changed since the last one): sign up, place an order, pay with test card `4084 0840 8408 4081` (CVV 408, PIN 0000, OTP 123456), accept and mark ready on the kitchen board, enter and confirm a counter order, check the emails arrive (customer and support@), open `GET /api/admin/reports/daily?date=<today>`.

**b. Migrate production.** The guard refuses production unless `CONFIRM_PRODUCTION_DB` is set for this session.

```powershell
git switch main; git pull
npm ci; npm run lint; npm run typecheck; npm test
$s = Read-Host -AsSecureString "production DATABASE_URL (direct)"
$env:DATABASE_URL = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
$env:DATABASE_BRANCH = "production"; $env:CONFIRM_PRODUCTION_DB = "production"
npm run db:check        # must name branch "production" and host ep-cold-brook-bjvorahe…; stop if not
npm run db:migrate
npm run admin:create    # first admin only; prints the target first, Ctrl+C if it is wrong
Remove-Item Env:DATABASE_URL, Env:DATABASE_BRANCH, Env:CONFIRM_PRODUCTION_DB; Remove-Variable s
```

Never run `npm run db:seed` on production: it loads the sample menu.

**c. Deploy.**

```powershell
npm run deploy:production
```

It refuses to run while `env.production` holds a placeholder, or from anything but a clean `main` equal to `origin/main`. The output must name `e-sweet-api-production`, `APP_ENV ("production")` and the production Hyperdrive ID, and list three cron triggers.

**d. Check the Worker, then switch the sites.**

- `https://e-sweet-api-production.<subdomain>.workers.dev/api/health` returns `{"status":"ok"}`.
- Merge the two one-line PRs that point the sites' `API` service binding at `e-sweet-api-production` (e-sweet #69 and e-sweet_admin #23, prepared as drafts), and let both sites deploy. Previews stay on staging. To go back, revert them.

Then, on the live domains:

- `https://<site>/api/health` returns `{"status":"ok"}`.
- `https://<site>/api/docs` and `/api/health/db` return **404** (they are off in production).
- `https://<site>/api/menu` answers (empty until the menu is entered).

**e. Enter the business.** The owner's admin account is the one `npm run admin:create` made in step b (it asks for email, name and a password; run it with the owner present so they type their own password, since staff have no password reset yet). Sign in to the staff app as the admin: menu, prices, pack and delivery fees, opening hours. Invite the kitchen, counter and dispatch staff.

**f. Smoke test with real money.** Place a ₦100 order (a test item, then archive it), pay with a real card, check it reaches the kitchen board with its call-out number and the confirmation email arrives, move it to ready and completed, then refund it in the Paystack dashboard. Check `GET /api/admin/reports/daily` shows it.

## 4. When something goes wrong

**Roll back the Worker** (does not touch the database):

```powershell
npx wrangler deployments list --env production
npx wrangler rollback --env production
```

**Undo a bad migration.** Migrations only go forward. In the Neon console, restore the `production` branch to a time just before the migration (Branches → production → Restore; the window depends on the Neon plan's history retention), roll the Worker back to the matching version, and fix the migration in a new PR. Orders and payments written after that time are lost from the database, so note them from the Paystack dashboard first.

**Paystack.** Payments are confirmed only by the webhook and Verify. If orders stay in `awaiting_payment` after paying: check the webhook URL in the dashboard and the Worker logs for `webhook_signature_refused` (wrong key) or `paystack_unavailable`. The 5-minute job retries stored webhooks and expires unpaid orders (30 minutes after checkout; up to 2 hours while a transfer is in flight).

**Money that needs a refund** (paid after expiry, wrong amount, a paid order rejected or cancelled) is emailed to support@ with the order code, amount and Paystack reference. Refund it in the Paystack dashboard, or at the counter for a counter order.

**Emails not arriving.** The 1-minute job sends them and retries 5 times. Check the Worker logs for `notification_retry` / `notification_failed`, and the Resend dashboard.

**Logs.** Cloudflare dashboard → Workers → `e-sweet-api-production` → Logs. Logs carry IDs only, never names, emails, phones or addresses.

## 5. Who to call

| What | Who |
| --- | --- |
| Backend (API, database, jobs) | The backend team (see HANDOVER.md; Ola for one week after the handover) |
| Frontend, routing, Paystack and Resend dashboards | Heritage |
| Payments failing on Paystack's side | Paystack support, and status.paystack.com |
| Workers or Hyperdrive down | cloudflarestatus.com |
| Database down | neonstatus.com |
