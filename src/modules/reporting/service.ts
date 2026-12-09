import { AppError } from '../../shared/errors';
import { lagosDayRangeUtc } from '../../shared/time';
import type { Executor } from '../../shared/tx';
import { paidOrderGroups, type PaidOrderGroup } from './repo';
import type { DailyReport } from './schemas';

/** Adds the groups up under `keyOf`, revenue counting only orders that were not refunded. */
const rollUp = <K extends string>(
  groups: PaidOrderGroup[],
  keyOf: (group: PaidOrderGroup) => K,
): Map<K, { count: number; revenueKobo: number }> => {
  const totals = new Map<K, { count: number; revenueKobo: number }>();
  for (const group of groups) {
    const entry = totals.get(keyOf(group)) ?? { count: 0, revenueKobo: 0 };
    entry.count += group.count;
    if (!group.refunded) entry.revenueKobo += group.totalKobo;
    totals.set(keyOf(group), entry);
  }
  return totals;
};

/**
 * The owner's totals for one Lagos day: orders paid that day, their revenue (less orders rejected
 * or cancelled after payment, shown apart as refunds), by fulfilment, source and payment channel.
 */
export const dailyReport = async (db: Executor, date: string): Promise<DailyReport> => {
  let range: { start: Date; end: Date };
  try {
    range = lagosDayRangeUtc(date);
  } catch {
    throw new AppError('VALIDATION_ERROR', { field: 'date', message: 'That day does not exist.' });
  }
  const groups = await paidOrderGroups(db, range.start, range.end);
  const refunded = groups.filter((g) => g.refunded);
  const all = rollUp(groups, () => 'all');
  const total = all.get('all') ?? { count: 0, revenueKobo: 0 };
  return {
    date,
    orders: total.count,
    revenueKobo: total.revenueKobo,
    refunds: {
      count: refunded.reduce((n, g) => n + g.count, 0),
      totalKobo: refunded.reduce((n, g) => n + g.totalKobo, 0),
    },
    byFulfilment: [...rollUp(groups, (g) => g.fulfilmentType)].map(([fulfilmentType, line]) => ({
      fulfilmentType,
      ...line,
    })),
    bySource: [...rollUp(groups, (g) => g.source)].map(([source, line]) => ({ source, ...line })),
    byPaymentChannel: [...rollUp(groups, (g) => `${g.provider}|${g.channel}`)].map(
      ([key, line]) => {
        const [provider = '', channel = ''] = key.split('|');
        return { provider, channel, ...line };
      },
    ),
  };
};
