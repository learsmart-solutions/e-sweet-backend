import { describe, expect, it } from 'vitest';
import type { Db } from './db';
import type { Executor, Tx } from './tx';

// A cross-module write function takes a Tx so it can only run inside someone else's transaction.
type ClaimSomething = (tx: Tx, id: string) => Promise<void>;
// A repo read accepts either.
type ReadSomething = (exec: Executor, id: string) => Promise<void>;

// Type tests: checked by `npm run typecheck`, never executed.
export const typeChecks = (claim: ClaimSomething, read: ReadSomething, db: Db, tx: Tx) => {
  // @ts-expect-error -- a bare Db must not be accepted where a transaction is required.
  void claim(db, 'id');
  void claim(tx, 'id');
  void read(db, 'id');
  void read(tx, 'id');
};

describe('Tx type', () => {
  it('is enforced by typecheck (see the @ts-expect-error above)', () => {
    expect(typeof typeChecks).toBe('function');
  });
});
