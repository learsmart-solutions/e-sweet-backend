# Research: the transaction (`tx`) pattern

Status: approved by Ola, 4 Dec 2026.

Task 1.1 (C06/07) · Makes `foundations.md` part A concrete. **This is the only transaction pattern; later modules reuse it, not a second one.**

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
| Fit | Matches CLAUDE.md §5.3 and midday. | Hides what review must check. | Conflicts with §5.1. |

**Choice: lifecycle from route to repo.**
1. **Middleware** adds a lazy `getDb()`. On first use it builds `new pg.Client(c.env.HYPERDRIVE.connectionString)`, connects, wraps it in `drizzle()`, and ends it with `c.executionCtx.waitUntil(client.end())`. There is one client per request and nothing at module scope. Routes that don't touch the database open nothing.
2. **Route** calls one service function: `svc(getDb(), actor, input)`.
3. **Entry service** (the module owning the action) runs `withTx(exec, fn)`, which is `exec.transaction(fn)` plus error mapping. This is the only place a transaction starts.
4. Inside, it calls its own **repo** `(tx, …)` and **other modules through their `index.ts`** with the same `tx`: `promotions.claimCoupon(tx, …)`. Cross-module write functions are typed `(tx: Tx, …)` and never call `withTx`. Repos take `Executor = Db | Tx`.
5. On return, **commit**, then the route sends JSON. Outside calls run after commit, through the outbox (§5.6).

**On Workers and Hyperdrive.** Keep transactions short: database awaits only, because the pinned connection blocks the pool (about 20 connections on Free). Read Committed. Concurrent requests use separate clients and transactions; a conditional update (`WHERE status = $from`), a unique constraint or `SELECT … FOR UPDATE` decides the winner, and the loser gets a domain error. No `SET` outside a transaction, and only `pg_advisory_xact_lock`. Hyperdrive caching is already off.

**Failure cases.**
- A throw rolls back everything, other modules' writes included.
- A Worker killed mid-transaction: Postgres rolls back on connection loss (source 4). Hyperdrive's docs don't say what it does with a half-open transaction, so test it on staging before launch.
- Commit succeeds but the response is lost: the client retries, and idempotency keys (order creation) cover it.
- `40P01` deadlock maps to `INTERNAL_ERROR`. Prevent it by always locking rows in the same order.

**Test isolation (integration, `tests/integration`, Node + `pg` against Postgres 17).**
- CI uses the `postgres:17` service container (`esweet_test`). Locally, use a dedicated test database, never your `dev-<name>` branch; the production guard refuses the production host.
- `globalSetup` runs migrations once. `fileParallelism: false`, because there is one database.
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
9. Staging: a request that times out mid-transaction leaves no rows.
