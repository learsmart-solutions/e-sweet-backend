# Research: error format, request IDs, logging and audit

Status: for Heritage's review, 5 Dec 2026.

**Problem.** The website and staff app must tell errors apart by a stable code, never by parsing English. One request must be traceable through the logs without personal data in them. Every admin change needs a record of who changed what, which commits or rolls back with the change itself.

**Sources** (read 4 Dec 2026)
1. [RFC 9457 Problem Details](https://www.rfc-editor.org/rfc/rfc9457): `application/problem+json`; `type` is the primary identifier (default `about:blank`); "Problem details are not a debugging tool".
2. [Hono exceptions](https://hono.dev/docs/api/exception) and [requestId](https://hono.dev/docs/middleware/builtin/request-id): `getResponse()` "is not aware of Context", so headers set on `c` must be copied; requestId trusts an incoming `X-Request-Id` unless `headerName: ''`.
3. [OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html): never log session ids, tokens, passwords, sensitive PII or connection strings; sanitise CR/LF; logging failures must not stop the app.
4. [Nigeria Data Protection Act 2023](https://ncc.gov.ng/media/801/view) (official gazette): s.24(1)(c) data "limited to the minimum necessary", (d) retention, (f) and 24(2) security; s.34 erasure on request; s.39 technical measures; s.40(2) breach notice to the Commission "within 72 hours".
5. [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/): JSON fields indexed, 7-day retention, 256 KB per line.

| | A. Handoff envelope (chosen) | B. RFC 9457 | C. Mix of both |
|---|---|---|---|
| Shape | `{ error: { code, message, field, requestId } }` | `{ type, title, status, detail, instance }` | Envelope plus `type`/`status`, or problem+json plus `code` |
| Trade-off | Not a standard, so generic tools can't read it. | Standard, but we would host `type` URIs, and the handoff and frontend already use A. | Two half-conventions; nobody's tooling fits. Rejected. |

**Choice: A, the handoff's shape.** `Content-Type: application/json`, status always set.
- `code` is stable UPPER_SNAKE. `message` is safe to show. `field` is always present (`string | null`), `null` when no single field is to blame. `requestId` is on every error.
- No `fields` array: one field per error, and the frontend checks the whole form before sending.
- Codes: sign-in (`EMAIL_TAKEN`, `INVALID_CREDENTIALS`, `USE_GOOGLE` 409, `EMAIL_NOT_VERIFIED`, `INVALID_ID_TOKEN`, `CODE_INVALID`, `CODE_EXPIRED`, `CODE_LOCKED`, `PHONE_TAKEN`, `INVALID_PHONE`, `REFERRAL_CODE_LOCKED`, `PROFILE_INCOMPLETE`; statuses below), general (`VALIDATION_ERROR` 422, `UNAUTHENTICATED` 401, `RATE_LIMITED` 429, `INTERNAL_ERROR` 500), plus `FORBIDDEN` 403, `NOT_FOUND` 404 (also for another user's resource), `CONFLICT` 409, `INVALID_STATE_TRANSITION` 409, `IDEMPOTENCY_KEY_REUSED` 422, `PAYLOAD_TOO_LARGE` 413, `UNSUPPORTED_MEDIA_TYPE` 415, `DEPENDENCY_UNAVAILABLE` 503. Status comes from the code table, never from the caller. `REFERRAL_CODE_INVALID` is 422.
- Where they come from. A failed Zod check gives `VALIDATION_ERROR` (422): `field` is the first failing path (e.g. `contact.phone`) and `message` is the schema's own message. Malformed JSON also gives `VALIDATION_ERROR`, with `field: null`. A body that isn't JSON gives `UNSUPPORTED_MEDIA_TYPE` (415). Hono's own error messages are never passed on. Unknown routes give `NOT_FOUND`. A missing or invalid configuration key gives `INTERNAL_ERROR`, and only the key's name is logged.
- Code layout: `AppError` and the code table are in `src/shared/errors.ts`; the Hono handler (`onError`, `notFound`) is in `src/http/errorHandler.ts`.
- One exception: the `/api/health/db` probe answers 503 with `{ "status": "not ok" }`, not the error envelope. It is for monitoring, not for the apps.
- Request ID: always our own `crypto.randomUUID()`; the client's header is ignored. Sent as `X-Request-Id`, copied onto error responses.

**Logging.** *Legal obligations (NDPA):* collect and keep only what the purpose needs (s.24(1)(c), (d)); secure it (s.24(2), s.39); be able to erase on request (s.34); report breaches in 72 h (s.40), and personal data in logs widens what a breach covers. *Our extra safeguards (not required by law):* an allow-list logger (`requestId`, `event`, `method`, route pattern, `status`, `durationMs`, `userId`, `role`, entity ids, `errorCode`, `pgCode`, `constraint`, `job`, `count`, plus `errorName` and `configKey`). `errorName` and `configKey` only take values from fixed lists. `errorName` is a known class name, and anything else is logged as `OtherError`, because a custom class can be named anything. `configKey` is one of the Worker's config key names. Then a backstop that drops any value matching an email or Nigerian phone pattern; no headers, bodies, query strings or raw URLs; never Postgres `message`/`detail` or `err.cause`; CR/LF stripped, values capped; the logger never throws.

**Cloudflare's own request logs.** With observability on, Cloudflare writes one invocation log per request ("<method> <URL>") outside our logger. Its docs don't say whether the query string or headers are included, so check one on staging. Either way, the rule is: **no personal data in URLs or query strings** (use the request body or a header we don't log). If the query string turns out to be recorded, set `observability.logs.invocation_logs` to `false` in `wrangler.jsonc`. **Not checked yet:** needs a staging deploy.

**Audit row.** `audit_log(id, at, actor_id, actor_role, action, entity_type, entity_id, before jsonb, after jsonb, request_id)`. Written by `audit.record(tx, entry)` in the caller's transaction, so it commits or rolls back with the change. Insert only. Personal fields (names, emails, phones) are stored as `"[changed]"` markers, never values, so erasure (s.34) never has to touch audit rows.

**Failure cases:** thrown non-Errors; errors after headers were set; Postgres detail like `Key (phone)=(+234…)`; Zod messages echoing input; a rolled-back change leaving an audit row.

**Test plan** (written before the code)
1. Every code gives its status and the exact shape above; `field` is `null`, never missing.
2. `throw "x"`, `throw null` and a Postgres error give `INTERNAL_ERROR` with the fixed message and no detail.
3. An incoming `X-Request-Id` is ignored; the header matches `requestId` in the body, including on 404 and 500. The test sends an encoded `%0D%0A` value, because the fetch API refuses to build a header containing a raw CR or LF, so a raw `a\nb` can't reach the Worker that way.
4. Log leak tests, feeding a fake console: nested objects (`{order:{customer:{phone}}}`), arrays, `Authorization` and `Cookie` headers, a JSON request body, a Zod issue with `received`, `err.cause` and a pg error `detail` holding an email and `+234…` number, keys like `msisdn`, and a circular object. The output holds no email, phone, token or name, and the request still succeeds. Also tested: a custom error whose name holds an email, a person's name or a token is logged as `OtherError`, and a `configKey` holding anything but a real key name is dropped.
5. An unknown log key is a type error (`@ts-expect-error`), and so is an unknown `configKey` value.
6. Audit: the row is written in the same tx; a thrown error after `record` leaves no row; a staff email change stores `"[changed]"`, not the email. **Not built yet:** this comes with staff sign-in.

**Changed during implementation (4 Dec 2026).** Each change is reflected in the text above:
- `REFERRAL_CODE_INVALID` is left out until it has a status.
- How validation, JSON, content-type and config failures map to codes.
- The handler lives in `src/http`.
- The health probe's 503 body.
- `errorName` and `configKey` added to the logger, both limited to fixed lists.
- The request-ID test uses an encoded value.
- The audit part isn't built yet.


**Sign-in statuses** (so the code table can be checked without the handoff or the auth contract):

| Status | Codes |
| --- | --- |
| 400 | `CODE_INVALID`, `CODE_EXPIRED`, `CODE_LOCKED` |
| 401 | `INVALID_CREDENTIALS`, `INVALID_ID_TOKEN` |
| 403 | `EMAIL_NOT_VERIFIED`, `PROFILE_INCOMPLETE` |
| 409 | `EMAIL_TAKEN`, `USE_GOOGLE`, `PHONE_TAKEN`, `PHONE_REQUIRED`, `PHONE_ALREADY_VERIFIED`, `USE_CHANGE_PHONE`, `REFERRAL_CODE_LOCKED` |
| 422 | `INVALID_PHONE`, `REFERRAL_CODE_INVALID` (with `field: "referralCode"`: a bad value in a form field) |

**Staff, ordering and payment statuses:**

| Status | Codes |
| --- | --- |
| 400 | `INVITE_INVALID` |
| 409 | `STORE_CLOSED`, `ITEM_UNAVAILABLE` (with `field: "items.<i>.menuItemId"`), `ORDER_NOT_PAYABLE`, `PAYMENT_IN_PROGRESS` |
| 422 | `AMOUNT_BELOW_TOTAL`, `AMOUNT_ABOVE_TOTAL`; a bag whose total would pass ₦100,000,000 is `VALIDATION_ERROR` with `field: "items"` |

**`USE_GOOGLE` is 409.** The handoff gave 401, but the password isn't wrong; the account just signs in another way, which conflicts with the account's state. The frontend keys on `code`, never on the status.
