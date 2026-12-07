import type { Db } from './db';
import { AppError, errorFacts, type ErrorCode } from './errors';

/**
 * An open transaction. Cross-module write functions take a Tx, never a Db, so they can only run
 * inside a transaction someone else started.
 */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** What repos accept: a plain handle for reads, or the caller's transaction. */
export type Executor = Db | Tx;

/** Unique-constraint names (23505) that mean a known domain error, e.g. users_phone_key. */
export type ConstraintErrors = Readonly<
  Record<string, { code: ErrorCode; field: string | null; message?: string }>
>;

const UNIQUE_VIOLATION = '23505';

/**
 * Runs fn in a transaction and commits when it returns; any throw rolls back every write made
 * through tx, in every module. Called only by the entry service of a business action. Given a
 * Tx (e.g. in a test), it opens a savepoint instead.
 *
 * Keep fn to database work only: no outside calls while the transaction is open.
 *
 * One request has one pg client, so await database calls one after another. Concurrent calls on
 * the same client misbehave: a select run next to an open transaction runs inside it; two
 * concurrent withTx calls share one BEGIN, so the first COMMIT commits both and one rollback
 * undoes both; two concurrent savepoints are both named sp1.
 */
export const withTx = async <T>(
  exec: Executor,
  fn: (tx: Tx) => Promise<T>,
  options: { constraints?: ConstraintErrors } = {},
): Promise<T> => {
  try {
    return await exec.transaction(fn);
  } catch (error) {
    if (error instanceof AppError) throw error;
    const { driverCode, constraint } = errorFacts(error);
    const known = constraint === undefined ? undefined : options.constraints?.[constraint];
    if (driverCode === UNIQUE_VIOLATION && known) {
      throw new AppError(known.code, { field: known.field, message: known.message });
    }
    // Anything else reaches the error handler, which answers INTERNAL_ERROR.
    throw error;
  }
};
