# Research: error format, request IDs, logging and audit

Status: approved by Ola, 4 Dec 2026.

Task 1.1 (C06/07) · Updates `foundations.md` parts B and C (see "Changes" below).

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
| Trade-off | Not a standard, so generic tools can't read it. | Standard, but we would host `type` URIs, and the contract, S1 and the frontend all assume A. | Two half-conventions; nobody's tooling fits. Rejected. |

**Choice: A, exactly as in `docs/customer-auth.openapi.yaml`.** `Content-Type: application/json`, status always set.
- `code` is stable UPPER_SNAKE. `message` is safe to show. `field` is always present, `null` when no single field is to blame. `requestId` is on every error (the contract makes it optional, so this fits).
- No `fields` array: one field per error, and the frontend checks the whole form before sending.
- Codes: the contract's 17 (incl. `VALIDATION_ERROR` 422, `INTERNAL_ERROR` 500, `USE_GOOGLE` 409) plus `FORBIDDEN` 403, `NOT_FOUND` 404 (also for another user's resource), `CONFLICT` 409, `INVALID_STATE_TRANSITION` 409, `IDEMPOTENCY_KEY_REUSED` 422, `PAYLOAD_TOO_LARGE` 413, `UNSUPPORTED_MEDIA_TYPE` 415, `DEPENDENCY_UNAVAILABLE` 503. Status comes from the code table, never from the caller.
- Request ID: always our own `crypto.randomUUID()`; the client's header is ignored. Sent as `X-Request-Id`, copied onto error responses.

**Logging.** *Legal obligations (NDPA):* collect and keep only what the purpose needs (s.24(1)(c), (d)); secure it (s.24(2), s.39); be able to erase on request (s.34); report breaches in 72 h (s.40), and personal data in logs widens what a breach covers. *Our extra safeguards (not required by law):* an allow-list logger (`requestId`, `event`, `method`, route pattern, `status`, `durationMs`, `userId`, `role`, entity ids, `errorCode`, `pgCode`, `constraint`, `job`, `count`); a backstop that drops any value matching an email or Nigerian phone pattern; no headers, bodies, query strings or raw URLs; never Postgres `message`/`detail` or `err.cause`; CR/LF stripped, values capped; the logger never throws.

**Audit row.** `audit_log(id, at, actor_id, actor_role, action, entity_type, entity_id, before jsonb, after jsonb, request_id)`. Written by `audit.record(tx, entry)` in the caller's transaction, so it commits or rolls back with the change. Insert only. Personal fields (names, emails, phones) are stored as `"[changed]"` markers, never values, so erasure (s.34) never has to touch audit rows.

**Failure cases:** thrown non-Errors; errors after headers were set; Postgres detail like `Key (phone)=(+234…)`; Zod messages echoing input; a rolled-back change leaving an audit row.

**Test plan** (written first in 1.2)
1. Every code gives its status and the exact contract shape; `field` is `null`, never missing.
2. `throw "x"`, `throw null` and a Postgres error give `INTERNAL_ERROR` with the fixed message and no detail.
3. An incoming `X-Request-Id: a\nb` is ignored; the header matches `requestId` in the body, including on 404 and 500.
4. Log leak tests, feeding a fake console: nested objects (`{order:{customer:{phone}}}`), arrays, `Authorization` and `Cookie` headers, a JSON request body, a Zod issue with `received`, `err.cause` and a pg error `detail` holding an email and `+234…` number, keys like `msisdn`, and a circular object. The output holds no email, phone, token or name, and the request still succeeds.
5. An unknown log key is a type error (`@ts-expect-error`).
6. Audit: the row is written in the same tx; a thrown error after `record` leaves no row; a staff email change stores `"[changed]"`, not the email.

**Changes to approved `foundations.md` (need Ola's OK):** `VALIDATION_FAILED` 400 → `VALIDATION_ERROR` 422; `INTERNAL` → `INTERNAL_ERROR`; drop `fields`; `field` always present. Reason: the contract the frontend builds against says so. The handoff says `USE_GOOGLE` is 401; the contract says 409, and section 0 makes the contract win.
