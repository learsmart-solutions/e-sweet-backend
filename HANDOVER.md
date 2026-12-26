# Handover: e'sweet API

State on 17 Dec 2026, for the developers taking over. Commands live in [README.md](README.md) (run, test, deploy to staging) and [RUNBOOK.md](RUNBOOK.md) (production and incidents); this file is the map: what is where, what is live, what is in flight, and what is still missing.

## 1. Accounts and access

Ask the lead developer to add you to each of these. Secrets are never sent in chat or email: whoever needs one sets it with `wrangler secret put` or reads it in the provider's dashboard.

| What | Where | Used for |
| --- | --- | --- |
| Code and CI | GitHub `learsmart-solutions/e-sweet-backend` | PRs into `main`, reviewed by the lead. CI (`.github/workflows/ci.yml`) runs lint, typecheck, unit tests, `deps:check` and integration tests on Postgres 17. |
| Hosting | Cloudflare account: Workers `e-sweet-api-staging` and `e-sweet-api-production`, Hyperdrive configs, Workers Logs | Deploys, secrets, logs. The site Workers (`e-sweet`, `esweet_admin`) forward `/api/*` to the API by a service binding. |
| Database | Neon project, branches `production`, `staging`, `preview`, plus one `dev-<name>` per developer | Postgres. The production endpoint ID is in `db/target.ts`; database commands refuse it without `CONFIRM_PRODUCTION_DB=production`. |
| Payments | Paystack dashboard (the owner's business account) | Test keys on staging and preview, the live key on production only. Webhook URL `https://<site>/api/payments/paystack/webhook`. |
| Email | Resend, sending domain `mail.e-sweet.ng` | Sign-in codes, order emails, support alerts, the owner's report. |
| Google sign-in | Google Cloud OAuth client (ID-token flow, no client secret) | `GOOGLE_CLIENT_ID`; each site origin must be an authorised JavaScript origin. |

Worker secrets: `BETTER_AUTH_SECRET` (different per environment), `RESEND_API_KEY`, `PAYSTACK_SECRET_KEY`. Plain settings (`EMAIL_FROM`, `EMAIL_REPLY_TO`, `ALERT_EMAIL`, `GOOGLE_CLIENT_ID`, `REQUIRE_PHONE_VERIFIED`, …) are `vars` per environment in `wrangler.jsonc`. Local values go in `.dev.vars` (git-ignored; names in `.dev.vars.example`).

## 2. Code map

Each module lives in `src/modules/<name>/` with the layers described in the README (routes → service → repo, schemas, tables, index). Modules talk only through each other's `index.ts`.

| Module | What it does | Main endpoints |
| --- | --- | --- |
| identity | Staff: invite-only accounts, 12-hour sessions, roles `admin`, `attendant`, `chef`, `driver`. Customers: email + password with 6-digit email codes, Google ID-token sign-in, password reset in two steps (`verify-reset-code` then `reset-password` with a token), `/me` profile, 30-day sessions. Built on Better Auth, wrapped by our own routes and limits. | `/staff/auth/sign-in`, `/staff/auth/sign-out`, `/staff/me`, `/staff/invites`, `/auth/*`, `/me` |
| catalog | Public menu, categories, sold-out-for-today, admin menu edits (audited), plate options (groups such as Protein and Sides attached to dishes). | `/menu`, `/admin/menu`, `/admin/categories`, `/admin/menu-items` (incl. sold-out, archive, restore) |
| settings | Opening hours, pause, pack fee, delivery fee. | `/store`, `/admin/store` |
| checkout | Prices a bag from the server's own menu and settings (picks, packs, delivery). Never trusts a client price. | `/checkout/quote` |
| orders | Web and counter orders, idempotency keys, the order state machine (`transition()` is the only way a status changes), order history, the kitchen feed version. | `/orders`, `/orders/{code}`, `/me/orders`, `/counter/orders`, `/counter/totals` |
| payments | Paystack checkout, webhook inbox (stored, then processed), Verify, the sweeper that expires unpaid orders, counter (manual) payment confirmation, receipt data. | `/orders/{code}/pay`, `/payments/paystack/webhook`, `/counter/orders/{code}/confirm-payment` |
| kitchen | The board for chef, attendant and driver: accept, reject, ready, collected, out for delivery, delivered, delivery failed, cancel; the receipt. | `/kitchen/orders`, `/kitchen/orders/{code}/<action>`, `/kitchen/orders/{code}/receipt` |
| notifications | The outbox and its sender: order emails, support alerts. | (no routes) |
| reporting | The daily report and its read-only views. | `/admin/reports/daily` |
| audit | `audit_log` rows for every admin change, written in the same transaction. | (no routes) |
| accounts, promotions, support | Empty placeholders for customer-account work (addresses, coupons, referrals, support reports). | none yet |

Scheduled jobs (`src/jobs/scheduled.ts`; crons in `wrangler.jsonc`):
- every minute, 07:00 to 23:59 Lagos: send due outbox messages;
- every 5 minutes, 07:00 to 23:59 Lagos: retry stored Paystack webhooks, then expire unpaid orders (Verify first; transfers still in flight get up to 2 hours);
- hourly overnight (00:35 to 06:35 Lagos): both of the above, so the Neon database can sleep in between. If the shop's hours change a lot, move these schedules too;
- daily at 02:30 UTC (03:30 Lagos): queue the owner's daily report, and delete old sign-in and rate-limit counters, expired email codes and reset tokens, old idempotency keys and sent outbox rows.

Every job is safe to run twice.

## 3. What's live

Built and running on staging: customer and staff sign-in, menu and store settings, quotes, web and counter orders, Paystack payments (webhook, Verify, sweeper), counter payment confirmation, the kitchen board, driver assignment, receipts (with Paystack's fee), order emails, support alerts, the daily report, the audit log, two-step password reset, plate options on the menu.

**The live site e-sweet.ng currently calls the staging API** (staging database, Paystack test mode). The production Worker is set up but not deployed. To switch:
1. The owner's live Paystack secret key is set on production (`npx wrangler secret put PAYSTACK_SECRET_KEY --env production`; the Worker refuses a test key there).
2. Production reuses the staging Resend key for now (its own key later).
3. Migrate the production database, deploy, create the owner's admin account (`npm run admin:create`), and change the service binding in the `e-sweet` and `esweet_admin` Workers from `e-sweet-api-staging` to `e-sweet-api-production`. Step by step: [RUNBOOK.md](RUNBOOK.md) sections 2 and 3.

## 4. In flight

| Work | State |
| --- | --- |
| Owner's daily report email (#37) | Rebased, migration renumbered to 0017, production `OWNER_REPORT_EMAIL` set. Ready for review; merge before #42. |
| Plate options, part 2 (#42): checkout prices the picks; orders keep copies; the same dish can be on several lines | Open, CI green. Its migration becomes 0018 after #37 merges. |
| Plate options, part 3 (#44): picks and notes on order views, the receipt and the kitchen board | Open, stacked on #42. |
| Plate options, part 4 (#45): the owner manages groups, options and which dishes offer them, in the admin (audited) | Open, stacked on #44. The admin app needs a screen for it. |
| Site switch to the production API (e-sweet #69, e-sweet_admin #23) | Drafts. Merge only after the production API is deployed and checked (RUNBOOK section 3d). |

Plate options are agreed as: every main dish takes **Protein** (required, exactly one) and **Sides** (optional, no limit); prices are placeholders until the owner edits them. Release order matters: deploy the API first with no groups attached, ship the site and the admin counter screen that send `optionIds`, *then* attach groups to dishes; otherwise orders from a screen that doesn't send picks are refused for those dishes. Design: [docs/research/plate-options.md](docs/research/plate-options.md).

## 5. Not built yet

Asked for, not started:
- The rest of the admin **Team** screen API: change role (never the last active admin; audited). Listing, deactivating and reactivating staff are built (`/api/staff/members`); the admin app needs a screen for them.
- Admin **Sales** report: `GET /api/admin/reports/sales` for up to 31 days, by product, in the shape of `e-sweet_admin/src/data/sales.js`.
- Admin **Customers** API: masked phones, a WhatsApp redirect so the full number never reaches the browser, automations only between 10:00 and 18:00 (notes at the top of `e-sweet_admin/src/lib/customersApi.js`).
- New **email design** for all customer emails (Figma "Auth" page, section 8), logo at `https://e-sweet.ng/email/logo.png`; and a plain-text part plus a DMARC record for `e-sweet.ng` so Outlook stops filing codes as junk.

Planned from the start, not built:
- SMS phone verification (Termii) and phone changes; until then phones are collected but not verified (`REQUIRE_PHONE_VERIFIED=false`).
- Customer account features: saved addresses, food preferences, notification settings, change password, disconnect Google, delete account, referrals, coupons, profile photo, support reports (`accounts`, `promotions`, `support` modules).
- Customer email when a paid order is rejected or cancelled (wording to agree).
- Staff password reset and change (today only `admin:create` and invites set a staff password).
- A contact phone per order (different from the profile phone).
- Sentry error reporting; a working `preview` environment (its Hyperdrive ID is a placeholder).
- CI as a required check on `main` (worth turning on in the repository settings).

## 6. Rules the code keeps

Break one of these and something goes wrong with money or data, so reviews check them:

- **Money** is integer kobo (₦1,500 = 150000), only through `src/shared/money.ts`. No floats.
- **The server prices everything** from its own menu and settings; prices, totals and discounts from a client are ignored.
- **Orders keep copies** of names, prices, picks and fees as they were when placed.
- **Order status** changes only through `orders.transition()`: a conditional update, an `order_events` row and a stage timestamp in one transaction. Moves not in the table are refused.
- **Paid means confirmed by Paystack**: webhook signature on the raw body, then Verify and an amount check. The browser redirect never pays an order. Counter orders are confirmed by staff looking at the business account, recorded as provider `manual`.
- **Retries are safe**: idempotency keys on order creation, unique payment references and webhook event keys, every job safe to run twice.
- **No outside call** (Paystack, email) while a database transaction is open; messages go through the outbox.
- **Permissions on the server**: role checks in the route, ownership checks in the service (customers see only their orders; drivers only orders assigned to them).
- **Admin changes are audited** in the same transaction.
- **Privacy** (Nigeria Data Protection Act 2023): no names, phones, emails, addresses or tokens in logs; log IDs.
- **Times** are stored in UTC and shown in Africa/Lagos.

## 7. Support after handover

One week from the handover session: fixes for bugs in what section 3 lists as built, where a bug means the API not doing what this file, the OpenAPI file or the tests describe. New features and changes go to the team taking over.
