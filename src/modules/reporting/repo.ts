import { and, asc, gte, lt, sql } from 'drizzle-orm';
import type { Executor } from '../../shared/tx';
import { reportPaidOrders as v } from './tables';

export type PaidOrderGroup = {
  source: string;
  fulfilmentType: string;
  provider: string;
  channel: string;
  /** Rejected or cancelled after payment: the money is refunded, not revenue. */
  refunded: boolean;
  count: number;
  /** Sums of the orders' own figures: total, and its split into food, packs, delivery, discount. */
  totalKobo: number;
  subtotalKobo: number;
  packFeeKobo: number;
  deliveryFeeKobo: number;
  discountKobo: number;
  /** What the paying payments brought in (overpayments included). */
  receivedKobo: number;
};

/** Orders paid in [start, end), grouped by source, fulfilment, payment and refund. */
export const paidOrderGroups = async (
  db: Executor,
  start: Date,
  end: Date,
): Promise<PaidOrderGroup[]> => {
  const refunded = sql<boolean>`${v.status} in ('rejected', 'cancelled')`;
  const rows = await db
    .select({
      source: v.source,
      fulfilmentType: v.fulfilmentType,
      provider: sql<string>`coalesce(${v.paymentProvider}, 'none')`,
      channel: sql<string>`coalesce(${v.paymentChannel}, 'unknown')`,
      refunded,
      count: sql<string>`count(*)`,
      totalKobo: sql<string>`coalesce(sum(${v.totalKobo}), 0)`,
      subtotalKobo: sql<string>`coalesce(sum(${v.subtotalKobo}), 0)`,
      packFeeKobo: sql<string>`coalesce(sum(${v.packFeeKobo}), 0)`,
      deliveryFeeKobo: sql<string>`coalesce(sum(${v.deliveryFeeKobo}), 0)`,
      discountKobo: sql<string>`coalesce(sum(${v.discountKobo}), 0)`,
      receivedKobo: sql<string>`coalesce(sum(${v.paymentAmountKobo}), 0)`,
    })
    .from(v)
    .where(and(gte(v.receivedAt, start), lt(v.receivedAt, end)))
    .groupBy(v.source, v.fulfilmentType, v.paymentProvider, v.paymentChannel, refunded)
    .orderBy(
      asc(v.source),
      asc(v.fulfilmentType),
      asc(v.paymentProvider),
      asc(v.paymentChannel),
      asc(refunded),
    );
  return rows.map((row) => ({
    ...row,
    count: Number(row.count),
    totalKobo: Number(row.totalKobo),
    subtotalKobo: Number(row.subtotalKobo),
    packFeeKobo: Number(row.packFeeKobo),
    deliveryFeeKobo: Number(row.deliveryFeeKobo),
    discountKobo: Number(row.discountKobo),
    receivedKobo: Number(row.receivedKobo),
  }));
};
