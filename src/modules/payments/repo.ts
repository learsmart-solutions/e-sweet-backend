import { and, asc, desc, eq, gte, isNull, lt, ne, sql } from 'drizzle-orm';
import type { Executor, Tx } from '../../shared/tx';
import type { VerifiedTransaction } from './gateway';
import { payments, webhookEvents, type ManualChannel, type PaymentStatus } from './tables';

export type PaymentRow = typeof payments.$inferSelect;
export type WebhookEventRow = typeof webhookEvents.$inferSelect;

/** A live attempt, and whether it is older than `staleSeconds` (by the database's clock). */
export type PendingPayment = PaymentRow & { stale: boolean };

export const findPendingPaystackPayment = async (
  db: Executor,
  orderId: string,
  staleSeconds: number,
): Promise<PendingPayment | undefined> =>
  (
    await db
      .select({
        payment: payments,
        stale: sql<boolean>`${payments.createdAt} < now() - make_interval(secs => ${staleSeconds})`,
      })
      .from(payments)
      .where(
        and(
          eq(payments.orderId, orderId),
          eq(payments.provider, 'paystack'),
          eq(payments.status, 'pending'),
        ),
      )
      .limit(1)
  ).map((row) => ({ ...row.payment, stale: row.stale }))[0];

/** The live attempt for the sweeper, with its age measured by the database's clock. */
export const findLiveAttemptForSweep = async (
  db: Executor,
  orderId: string,
  minutes: { recent: number; cap: number },
): Promise<(PaymentRow & { recent: boolean; pastCap: boolean }) | undefined> =>
  (
    await db
      .select({
        payment: payments,
        recent: sql<boolean>`${payments.createdAt} > now() - make_interval(mins => ${minutes.recent})`,
        pastCap: sql<boolean>`${payments.createdAt} < now() - make_interval(mins => ${minutes.cap})`,
      })
      .from(payments)
      .where(
        and(
          eq(payments.orderId, orderId),
          eq(payments.provider, 'paystack'),
          eq(payments.status, 'pending'),
        ),
      )
      .limit(1)
  ).map((row) => ({ ...row.payment, recent: row.recent, pastCap: row.pastCap }))[0];

export const findLatestPayment = async (
  db: Executor,
  orderId: string,
): Promise<PaymentRow | undefined> =>
  (
    await db
      .select()
      .from(payments)
      .where(eq(payments.orderId, orderId))
      .orderBy(desc(payments.createdAt), desc(payments.id))
      .limit(1)
  )[0];

export const findPaystackPayment = async (
  db: Executor,
  reference: string,
): Promise<PaymentRow | undefined> =>
  (
    await db
      .select()
      .from(payments)
      .where(and(eq(payments.provider, 'paystack'), eq(payments.reference, reference)))
      .limit(1)
  )[0];

/** A new live attempt. Fails on payments_one_pending_per_order_key if the order has one. */
export const insertPendingPayment = async (
  tx: Tx,
  values: { orderId: string; reference: string; amountKobo: number },
): Promise<PaymentRow> =>
  (
    await tx
      .insert(payments)
      .values({ ...values, provider: 'paystack' })
      .returning()
  )[0]!;

export const saveCheckoutUrl = async (db: Executor, id: string, url: string): Promise<void> => {
  await db
    .update(payments)
    .set({ checkoutUrl: url, updatedAt: sql`now()` })
    .where(eq(payments.id, id));
};

/** Ends a live attempt unpaid; false when it was no longer pending. */
export const closePendingPayment = async (
  db: Executor,
  id: string,
  to: Extract<PaymentStatus, 'abandoned' | 'failed'>,
): Promise<boolean> =>
  (
    await db
      .update(payments)
      .set({ status: to, updatedAt: sql`now()` })
      .where(and(eq(payments.id, id), eq(payments.status, 'pending')))
      .returning({ id: payments.id })
  ).length === 1;

/** Closes every pending Paystack attempt on the order (at most one, by the partial unique index). */
export const closePendingPaystackPayments = async (
  tx: Tx,
  orderId: string,
  to: Extract<PaymentStatus, 'abandoned' | 'failed'>,
): Promise<void> => {
  await tx
    .update(payments)
    .set({ status: to, updatedAt: sql`now()` })
    .where(
      and(
        eq(payments.orderId, orderId),
        eq(payments.provider, 'paystack'),
        eq(payments.status, 'pending'),
      ),
    );
};

/**
 * Records the payment as paid, from Verify's answer. Conditional, so of two processes settling the
 * same reference only one gets true; the other waits for its commit and then matches no row.
 */
export const markPaymentSucceeded = async (
  tx: Tx,
  id: string,
  verified: VerifiedTransaction,
): Promise<boolean> =>
  (
    await tx
      .update(payments)
      .set({
        status: 'succeeded',
        // Paystack names the channel on every successful charge; never leave it empty.
        channel: verified.channel ?? 'unknown',
        feesKobo: verified.feesKobo,
        gatewayResponse: verified.gatewayResponse,
        paidAt: verified.paidAt ?? sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(payments.id, id), ne(payments.status, 'succeeded')))
      .returning({ id: payments.id })
  ).length === 1;

/** Stores an accepted webhook once; undefined when the same event and reference were stored before. */
export const insertWebhookEvent = async (
  db: Executor,
  values: {
    eventType: string;
    resourceRef: string;
    amountKobo: number | null;
    currency: string | null;
  },
): Promise<WebhookEventRow | undefined> =>
  (
    await db
      .insert(webhookEvents)
      .values({ ...values, provider: 'paystack' })
      .onConflictDoNothing({
        target: [webhookEvents.provider, webhookEvents.eventType, webhookEvents.resourceRef],
      })
      .returning()
  )[0];

export const findWebhookEvent = async (
  db: Executor,
  eventType: string,
  resourceRef: string,
): Promise<WebhookEventRow | undefined> =>
  (
    await db
      .select()
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.provider, 'paystack'),
          eq(webhookEvents.eventType, eventType),
          eq(webhookEvents.resourceRef, resourceRef),
        ),
      )
      .limit(1)
  )[0];

export const countEventAttempt = async (db: Executor, id: number): Promise<void> => {
  await db
    .update(webhookEvents)
    .set({ attempts: sql`${webhookEvents.attempts} + 1` })
    .where(eq(webhookEvents.id, id));
};

/** Marks the event done, with why it did not pay an order (null when it did or already had). */
export const markEventProcessed = async (
  db: Executor,
  id: number,
  errorCode: string | null,
): Promise<void> => {
  await db
    .update(webhookEvents)
    .set({ processedAt: sql`now()`, lastErrorCode: errorCode })
    .where(and(eq(webhookEvents.id, id), isNull(webhookEvents.processedAt)));
};

/** Events accepted but not processed (the Worker stopped, or Paystack could not be asked). */
export const listUnprocessedEvents = (
  db: Executor,
  maxAttempts: number,
  limit: number,
): Promise<WebhookEventRow[]> =>
  db
    .select()
    .from(webhookEvents)
    .where(and(isNull(webhookEvents.processedAt), lt(webhookEvents.attempts, maxAttempts)))
    .orderBy(asc(webhookEvents.receivedAt))
    .limit(limit);

/** The first succeeded payment of an order (the one that paid it), or undefined. */
export const findSucceededPayment = async (
  exec: Executor,
  orderId: string,
): Promise<
  { provider: string; channel: string | null; reference: string; amountKobo: number } | undefined
> =>
  (
    await exec
      .select({
        provider: payments.provider,
        channel: payments.channel,
        reference: payments.reference,
        amountKobo: payments.amountKobo,
      })
      .from(payments)
      .where(and(eq(payments.orderId, orderId), eq(payments.status, 'succeeded')))
      .orderBy(asc(payments.paidAt))
      .limit(1)
  )[0];

/** The first succeeded payment of an order, with what a receipt shows, or undefined. */
export const findPaymentForReceipt = async (
  exec: Executor,
  orderId: string,
): Promise<
  | Pick<
      PaymentRow,
      | 'id'
      | 'provider'
      | 'channel'
      | 'reference'
      | 'amountKobo'
      | 'feesKobo'
      | 'paidAt'
      | 'confirmedByStaffId'
    >
  | undefined
> =>
  (
    await exec
      .select({
        id: payments.id,
        provider: payments.provider,
        channel: payments.channel,
        reference: payments.reference,
        amountKobo: payments.amountKobo,
        feesKobo: payments.feesKobo,
        paidAt: payments.paidAt,
        confirmedByStaffId: payments.confirmedByStaffId,
      })
      .from(payments)
      .where(and(eq(payments.orderId, orderId), eq(payments.status, 'succeeded')))
      .orderBy(asc(payments.paidAt), asc(payments.id))
      .limit(1)
  )[0];

export type ManualPaymentValues = {
  orderId: string;
  amountKobo: number;
  channel: ManualChannel;
  confirmedByStaffId: string;
  payerName: string | null;
};

/** Records a counter payment staff saw arrive: provider manual, succeeded now. */
export const insertManualPayment = async (tx: Tx, values: ManualPaymentValues): Promise<string> =>
  (
    await tx
      .insert(payments)
      .values({
        ...values,
        provider: 'manual',
        reference: `MAN-${crypto.randomUUID()}`,
        status: 'succeeded',
        paidAt: sql`now()`,
      })
      .returning({ id: payments.id })
  )[0]!.id;

export type CounterTotalRow = {
  channel: string;
  staffId: string;
  count: number;
  totalKobo: number;
};

/** Counter payments confirmed in [start, end), summed per channel and staff member. */
export const counterTotalsBetween = async (
  db: Executor,
  start: Date,
  end: Date,
): Promise<CounterTotalRow[]> =>
  (
    await db
      .select({
        channel: payments.channel,
        staffId: payments.confirmedByStaffId,
        count: sql<string>`count(*)`,
        totalKobo: sql<string>`coalesce(sum(${payments.amountKobo}), 0)`,
      })
      .from(payments)
      .where(
        and(
          eq(payments.provider, 'manual'),
          eq(payments.status, 'succeeded'),
          gte(payments.paidAt, start),
          lt(payments.paidAt, end),
        ),
      )
      .groupBy(payments.channel, payments.confirmedByStaffId)
      .orderBy(asc(payments.channel), asc(payments.confirmedByStaffId))
  ).map((row) => ({
    channel: row.channel ?? '',
    staffId: row.staffId ?? '',
    count: Number(row.count),
    totalKobo: Number(row.totalKobo),
  }));
