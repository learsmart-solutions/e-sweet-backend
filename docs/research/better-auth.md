# Research: why Better Auth, when staff use so little of it

Status: for Heritage's review, 7 Dec 2026.

**Problem.** For staff we switched off most of Better Auth: sign-up, its rate limiter, cookie cache, IP tracking, telemetry and password hashing. What staff use is session creation, lookup, signing and sign-out. Is the library worth it, or should sessions be our own code?

**What customers will need** (the handoff and `docs/customer-auth.openapi.yaml`): Google sign-in by ID token (frontend sends `idToken`, accepted only when `email_verified`), email and password, 6-digit email codes for verification, reset and sensitive changes, one-time SMS phone verification, one account per verified email across Google and password, 30-day sessions renewed with use.

**Sources**
1. [Better Auth docs](https://www.better-auth.com/docs): Drizzle adapter, Hono integration, Google sign-in with an ID token, the `emailOTP` and `phoneNumber` plugins, account linking, and `auth.api.*` server calls without mounting the HTTP handler.
2. [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html): random session IDs, `Secure`/`HttpOnly`/`SameSite` cookies, `__Host-` prefix, idle and absolute timeouts, server-side invalidation on sign-out.
3. [Lucia](https://lucia-auth.com/): the old library is deprecated; the site is now a guide to writing sessions yourself, i.e. the "own code" option below.
4. [OWASP Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html): same answer for unknown user and wrong password, throttling, password storage.

| | A. Better Auth (chosen) | B. Own sessions (Lucia-style) | C. Auth.js |
|---|---|---|---|
| Staff | Sessions, cookies, sign-out; we add idle limit, Postgres rate limit, Argon2id | About 150 lines: table, token, cookie, lookup | Built around OAuth redirects; credentials sign-in is limited |
| Customers | Google ID token, email codes, phone codes, account linking come as configured features | Each of those written and tested by us, including linking rules | Google redirect flow, not the handoff's ID-token flow; codes and phone by hand |
| Cost | ~300 KiB gzip (Kysely and adapters come with it); per-request instance | No dependency; every security detail is ours | Similar size; poor fit for the handoff |
| Risk | Defaults we must override (in-memory rate limit, cookie cache, IP storage) | Bugs in code nobody else runs | Fighting the framework |

**Choice: A.** Staff alone wouldn't justify it; customers would. Google ID-token sign-in, verified-email account linking and the code flows are the parts most likely to go wrong when written by hand, and both sign-in systems should share one way of doing sessions. Staff stay on a separate instance and tables, so customer settings can't loosen staff rules.

**Must survive:** a default switched back on by an upgrade (tests assert no sign-up route, no cookie cache, no IP stored); Better Auth errors reaching clients (all mapped to our codes); its in-memory limiter (off; our limit is in Postgres). Pin the version and read the changelog on every upgrade.

**Revisit if** the customer slice ends up using as little of it as staff do: then B, and drop the dependency.

**Test plan:** already in `tests/integration/staff-auth.test.ts` for staff (no sign-up, cookie attributes, sign-out deletes the session, idle and 12 h limits, rate limit in Postgres). The customer slice adds Google with `email_verified` false refused, unverified email never linked, `USE_GOOGLE` for a Google-only account.
