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

/** Most tries for a message: messages to the business get more than customer emails. */
export type AttemptLimits = { customer: number; alert: number };

/** Messages to the business (no customer): payment alerts and the owner's daily report. */
export const BUSINESS_KINDS = ['payment_needs_attention', 'owner_daily_report'] as const;

const limitFor = (limits: AttemptLimits) =>
  sql`case when kind in (${sql.join(
    BUSINESS_KINDS.map((kind) => sql`${kind}`),
    sql`, `,
  )}) then ${limits.alert}::int else ${limits.customer}::int end`;

/**
 * Gives up messages left sending by a run that died, once they have used every attempt: without
 * this, a message that keeps killing the run would be taken again forever. Returns their ids and
 * kinds.
 */
export const failStaleAtLimit = async (
  exec: Executor,
  limits: AttemptLimits,
): Promise<{ id: string; kind: NotificationKind }[]> =>
  (
    await exec.execute<{ id: string; kind: NotificationKind }>(sql`
      update ${notificationOutbox}
      set status = 'failed', locked_until = null, last_error_code = 'LEASE_EXPIRED'
      where status = 'sending' and locked_until < now() and attempts >= ${limitFor(limits)}
      returning id, kind`)
  ).rows;

/**
 * Takes up to `limit` due messages for this run: pending ones whose time has come, and sending ones
 * whose lease ran out (a run that died mid-way) with attempts left. Each is leased for
 * `leaseSeconds` and its attempt counted, in one statement; SKIP LOCKED keeps two runs from taking
 * the same row. The returned `attempts` is this run's claim: finishing the row checks it.
 */
export const claimDueMessages = async (
  exec: Executor,
  limit: number,
  leaseSeconds: number,
  limits: AttemptLimits,
): Promise<OutboxRow[]> => {
  const result = await exec.execute<{ id: string }>(sql`
    update ${notificationOutbox}
    set status = 'sending',
        locked_until = now() + make_interval(secs => ${leaseSeconds}),
        attempts = attempts + 1
    where id in (
      select id from ${notificationOutbox}
      where (status = 'pending' and next_attempt_at <= now())
         or (status = 'sending' and locked_until < now() and attempts < ${limitFor(limits)})
      order by next_attempt_at
      limit ${limit}
      for update skip locked
    )
    returning id`);
  const ids = result.rows.map((row) => row.id);
  if (ids.length === 0) return [];
  return exec.select().from(notificationOutbox).where(inArray(notificationOutbox.id, ids));
};

/** The row as this run claimed it: another run that took it over has counted another attempt. */
const heldBy = (claim: { id: string; attempts: number }) =>
  and(
    eq(notificationOutbox.id, claim.id),
    eq(notificationOutbox.status, 'sending'),
    eq(notificationOutbox.attempts, claim.attempts),
  );

/**
 * Ends a message this run still holds: sent, skipped (no one to send to) or failed for good. False
 * when another run took it over.
 */
export const finishMessage = async (
  exec: Executor,
  claim: { id: string; attempts: number },
  status: 'sent' | 'skipped' | 'failed',
  errorCode: string | null = null,
): Promise<boolean> =>
  (
    await exec
      .update(notificationOutbox)
      .set({
        status,
        lockedUntil: null,
        lastErrorCode: errorCode,
        sentAt: status === 'sent' ? sql`now()` : null,
      })
      .where(heldBy(claim))
      .returning({ id: notificationOutbox.id })
  ).length === 1;

/** Puts a message this run still holds back for a later run, after `delaySeconds`. */
export const retryMessageLater = async (
  exec: Executor,
  claim: { id: string; attempts: number },
  delaySeconds: number,
  errorCode: string,
): Promise<boolean> =>
  (
    await exec
      .update(notificationOutbox)
      .set({
        status: 'pending',
        lockedUntil: null,
        lastErrorCode: errorCode,
        nextAttemptAt: sql`now() + make_interval(secs => ${delaySeconds})`,
      })
      .where(heldBy(claim))
      .returning({ id: notificationOutbox.id })
  ).length === 1;

/** Deletes sent and skipped messages created more than `days` days ago. Returns how many. */
export const deleteFinishedBefore = async (exec: Executor, days: number): Promise<number> =>
  (
    await exec
      .delete(notificationOutbox)
      .where(
        and(
          inArray(notificationOutbox.status, ['sent', 'skipped']),
          sql`${notificationOutbox.createdAt} < now() - make_interval(days => ${days}::int)`,
        ),
      )
      .returning({ id: notificationOutbox.id })
  ).length;

/** Messages of this kind not sent yet: pending, being sent, or given up (failed). */
/** Whether a message with this dedupe key was ever queued (whatever became of it). */
export const messageQueued = async (exec: Executor, dedupeKey: string): Promise<boolean> =>
  (
    await exec
      .select({ id: notificationOutbox.id })
      .from(notificationOutbox)
      .where(eq(notificationOutbox.dedupeKey, dedupeKey))
      .limit(1)
  ).length === 1;

export const countUnsent = async (exec: Executor, kind: NotificationKind): Promise<number> => {
  const [row] = await exec
    .select({ n: sql<number>`count(*)::int` })
    .from(notificationOutbox)
    .where(
      and(
        eq(notificationOutbox.kind, kind),
        inArray(notificationOutbox.status, ['pending', 'sending', 'failed']),
      ),
    );
  return row?.n ?? 0;
};
