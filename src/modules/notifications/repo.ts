import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Executor } from '../../shared/tx';
import { notificationOutbox, type NotificationKind } from './tables';

export type OutboxRow = typeof notificationOutbox.$inferSelect;

export type NewMessage = {
  kind: NotificationKind;
  dedupeKey: string;
  userId: string | null;
  payload: Record<string, string | number | null>;
};

/** Adds a message unless one with the same dedupe key exists. True when it was added. */
export const insertMessage = async (exec: Executor, message: NewMessage): Promise<boolean> =>
  (
    await exec
      .insert(notificationOutbox)
      .values(message)
      .onConflictDoNothing({ target: notificationOutbox.dedupeKey })
      .returning({ id: notificationOutbox.id })
  ).length === 1;

/**
 * Takes up to `limit` due messages for this run: pending ones whose time has come, and sending ones
 * whose lease ran out (a run that died mid-way). Each is leased for `leaseSeconds` and its attempt
 * counted, in one statement; SKIP LOCKED keeps two runs from taking the same row.
 */
export const claimDueMessages = async (
  exec: Executor,
  limit: number,
  leaseSeconds: number,
): Promise<OutboxRow[]> => {
  const result = await exec.execute<{ id: string }>(sql`
    update ${notificationOutbox}
    set status = 'sending',
        locked_until = now() + make_interval(secs => ${leaseSeconds}),
        attempts = attempts + 1
    where id in (
      select id from ${notificationOutbox}
      where (status = 'pending' and next_attempt_at <= now())
         or (status = 'sending' and locked_until < now())
      order by next_attempt_at
      limit ${limit}
      for update skip locked
    )
    returning id`);
  const ids = result.rows.map((row) => row.id);
  if (ids.length === 0) return [];
  return exec.select().from(notificationOutbox).where(inArray(notificationOutbox.id, ids));
};

/** Ends a message this run holds: sent, skipped (no one to send to) or failed for good. */
export const finishMessage = async (
  exec: Executor,
  id: string,
  status: 'sent' | 'skipped' | 'failed',
  errorCode: string | null = null,
): Promise<void> => {
  await exec
    .update(notificationOutbox)
    .set({
      status,
      lockedUntil: null,
      lastErrorCode: errorCode,
      sentAt: status === 'sent' ? sql`now()` : null,
    })
    .where(and(eq(notificationOutbox.id, id), eq(notificationOutbox.status, 'sending')));
};

/** Puts a message back for a later run, after `delaySeconds`. */
export const retryMessageLater = async (
  exec: Executor,
  id: string,
  delaySeconds: number,
  errorCode: string,
): Promise<void> => {
  await exec
    .update(notificationOutbox)
    .set({
      status: 'pending',
      lockedUntil: null,
      lastErrorCode: errorCode,
      nextAttemptAt: sql`now() + make_interval(secs => ${delaySeconds})`,
    })
    .where(and(eq(notificationOutbox.id, id), eq(notificationOutbox.status, 'sending')));
};
