# Research: the transaction (`tx`) pattern

Status: for Heritage's review, 5 Dec 2026.

**This is the only transaction pattern; later modules reuse it, not a second one.**

**Problem.** One business action (place an order: order, coupon claim, payment attempt, outbox row) spans modules and must commit or fail as one. Workers can't keep a database connection between requests, and every query goes through Hyperdrive to Neon.

**Sources** (read 4 Dec 2026)
1. [Hyperdrive + Drizzle](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-drivers-and-libraries/drizzle-orm/): node-postgres is "the recommended driver"; postgres.js with Drizzle "is not currently supported"; "Create a new client instance for each request".
2. [Hyperdrive connection pooling](https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/): transaction mode, so one origin connection is held for a whole transaction; connections are `RESET` when returned; session advisory locks are not supported.
3. [Drizzle transactions](https://orm.drizzle.team/docs/transactions): `db.transaction(async tx => …, { isolationLevel })`; `tx.transaction` is a savepoint; a throw rolls back.
4. Postgres: [transactions](https://www.postgresql.org/docs/current/tutorial-transactions.html) (atomic; an error puts the block in an aborted state), [SAVEPOINT](https://www.postgresql.org/docs/current/sql-savepoint.html), [protocol termination](https://www.postgresql.org/docs/current/protocol-flow.html) (an open transaction is rolled back on normal or abnormal termination; read through a summary, still to re-read verbatim).
5. Open source: [midday-ai/midday](https://github.com/midday-ai/midday) (15k stars; Hono API, Drizzle, Postgres): query functions take the handle first (`createTeam(db: Database, …)`), and `packages/db/src/client.ts` defines `DatabaseOrTransaction = Database | TransactionClient`. AGPL, so ideas only, no copied code.

| | A. Pass `tx` explicitly (chosen) | B. `AsyncLocalStorage` implicit tx | C. Unit-of-work object |
|---|---|---|---|
| Risk | Passing `db` where `tx` was meant; blocked by types below. | You can't see from a signature whether code is in a transaction. | One object knows every module's repos, which breaks module boundaries. |
| Fit | Visible in every signature; same idea as midday. | Hides what review must check. | Couples the modules together. |

**Choice: lifecycle from route to repo.**
1. **Middleware** adds a lazy, async `c.var.getDb()`. On first use it builds `new pg.Client(c.env.HYPERDRIVE.connectionString)` (5 s connect and 10 s query timeouts), connects, wraps it in `drizzle()`, and ends it after the response with `c.executionCtx.waitUntil(client.end())`, also when the connection failed. There is one client per request, shared by every `getDb()` call in it, and nothing at module scope. Routes that don't touch the database open nothing.
2. **Route** calls one service function: `svc(await c.var.getDb(), actor, input)`.
3. **Entry service** (the module owning the action) runs `withTx(exec, fn, { constraints })`, which is `exec.transaction(fn)` plus error mapping. `constraints` maps unique-constraint names to domain errors, e.g. `{ users_phone_key: { code: 'PHONE_TAKEN', field: 'phone' } }`. A `23505` on a listed constraint becomes that `AppError`. Any other database error passes through unchanged and becomes `INTERNAL_ERROR` at the HTTP edge. This is the only place a transaction starts.
4. Inside, it calls its own **repo** `(tx, …)` and **other modules through their `index.ts`** with the same `tx`: `promotions.claimCoupon(tx, …)`. Cross-module write functions are typed `(tx: Tx, …)` and never call `withTx`. Repos take `Executor = Db | Tx`.
5. On return, **commit**, then the route sends JSON. Outside calls run after commit, through the outbox, never inside a transaction.

**On Workers and Hyperdrive.** Keep transactions short: database awaits only, because the pinned connection blocks the pool (about 20 connections on Free). Read Committed. Concurrent requests use separate clients and transactions; a conditional update (`WHERE status = $from`), a unique constraint or `SELECT … FOR UPDATE` decides the winner, and the loser gets a domain error. No `SET` outside a transaction, and only `pg_advisory_xact_lock`. Hyperdrive caching is already off.

**One database call at a time per request.** Each request has one `pg` Client, and Drizzle runs a transaction on that same connection when it is given a Client rather than a Pool. So within a request, `await` database calls one after another. Concurrent calls break the transaction:
- `Promise.all([withTx(db, …), db.select(…)])` runs the select inside the open transaction.
- Two concurrent `withTx(db, …)` calls share one `BEGIN`: the first `COMMIT` commits both, and a rollback in one undoes the other.
- Two concurrent savepoints in one transaction are both named `sp1`.

Nothing built so far does this. The same sentence goes in the comments on `getDb` and `withTx`.

**Timeouts.** Set `statement_timeout` and `idle_in_transaction_session_timeout` on the Neon role that Hyperdrive connects as (`ALTER ROLE … SET …`), not per query. Hyperdrive resets a connection to the role's defaults when it returns it to the pool, so role-level settings survive pooling. The idle-in-transaction timeout also covers a Worker killed mid-transaction: if Hyperdrive ever keeps a half-open transaction, Postgres ends it. Both are **20 s**: the client already gives up at 10 s, so a runaway query is stopped on the server shortly after, and a transaction abandoned by a killed Worker is ended after 20 s idle. These are starting values; tighten them once real query times are known. Migrations (`drizzle-kit migrate`) connect as the same role, so a migration that runs longer than 20 s needs `SET statement_timeout = 0;` at the top, or a separate role for the Worker. Settings are per branch: **set on staging, 5 Dec 2026; production must be set before its first migration and deploy.**

**Failure cases.**
- A throw rolls back everything, other modules' writes included.
- A Worker killed mid-transaction: Postgres rolls back on connection loss (source 4). Hyperdrive's docs don't say what it does with a half-open transaction, so test it on staging before launch.
- Commit succeeds but the response is lost: the client retries, and idempotency keys (order creation) cover it.
- `40P01` deadlock maps to `INTERNAL_ERROR`. Prevent it by always locking rows in the same order.

**Test isolation (integration, `tests/integration`, Node + `pg` against Postgres 17).**
- CI uses the `postgres:17` service container (`esweet_test`). Locally, use a dedicated test database, never your `dev-<name>` branch. `DATABASE_URL` is read from the shell only (never `.dev.vars`), and the harness refuses any host other than localhost and any database whose name doesn't end in `_test`.
- The harness applies the migrations on each test file's first connection; drizzle skips those already applied. There is no `globalSetup`, because Vitest also ran it for unit-only runs, which then needed a database. `fileParallelism: false` for every test file, because there is one database. This also makes unit runs slower: about 9 s instead of 5 s.
- Until module tables exist, the tests use test-only tables in an `it_harness` schema that the test files create and drop. These are never part of the migrations.
- **Default: rollback per test.** A helper opens an outer transaction and passes it to the service as `exec`. The service's `withTx` becomes a savepoint, and the helper throws a sentinel at the end, so nothing is committed.
- **Concurrency and commit tests** (`*.concurrent.test.ts`) need two real connections, so they commit for real and `TRUNCATE … CASCADE` the tables they touched in `afterEach`.

**Test plan:**
1. Commit returns the value.
2. A throw after writes in two modules rolls back both.
3. A caught savepoint failure keeps the outer writes; an uncaught one drops all.
4. Known `23505` gives a domain error; an unknown one gives `INTERNAL_ERROR`.
5. Two concurrent conditional updates: exactly one wins.
6. Type test: a cross-module write function rejects a bare `Db`.
7. A non-database route opens no client; a database route calls `end()` through `waitUntil`.
8. A rollback-per-test run leaves zero rows behind (checked from a second connection).
9. Staging: a request that times out mid-transaction leaves no rows. **Not run yet:** this needs staging.

**Changed during implementation (4 Dec 2026).** Each change is reflected in the text above:
- `getDb()` is async, and the client has connect and query timeouts.
- `withTx` takes an optional constraint map for known unique violations.
- Migrations run in the harness, not in `globalSetup`. `fileParallelism: false` applies to unit files too.
- The test database must be on localhost and have a name ending in `_test`. Its URL is read from the shell only.
- Test-only tables live in an `it_harness` schema.
- Server-side timeouts (see "Timeouts" above): set on staging, not yet on production.
- Test 2 also proves the writes reached Postgres before the rollback: the rows are visible inside the transaction, a write transaction ID is assigned, and `pg_xact_status` reports `aborted` afterwards.
