import { countUnsentAlerts } from '../notifications';
import { AppError } from '../../shared/errors';
import { lagosDayRangeUtc } from '../../shared/time';
import type { Executor } from '../../shared/tx';
import { paidOrderGroups, type PaidOrderGroup } from './repo';
import type { DailyReport } from './schemas';

type Line = { count: number; revenueKobo: number; receivedKobo: number };

/**
 * Adds the groups up under `keyOf`: count and revenue cover kept orders only (refunded ones are in
 * refunds), receivedKobo every paying payment. Lines come largest revenue first, ties by key, so
 * the order is the same on every load.
 */
const rollUp = (groups: PaidOrderGroup[], keyOf: (group: PaidOrderGroup) => string) => {
  const totals = new Map<string, Line>();
  for (const group of groups) {
    const entry = totals.get(keyOf(group)) ?? { count: 0, revenueKobo: 0, receivedKobo: 0 };
    if (!group.refunded) {
      entry.count += group.count;
      entry.revenueKobo += group.totalKobo;
    }
    entry.receivedKobo += group.receivedKobo;
    totals.set(keyOf(group), entry);
  }
  return [...totals].sort(
    ([keyA, a], [keyB, b]) =>
      b.revenueKobo - a.revenueKobo || (keyA < keyB ? -1 : keyA > keyB ? 1 : 0),
  );
};

const sumOf = (groups: PaidOrderGroup[], field: keyof PaidOrderGroup) =>
  groups.reduce((n, group) => n + (group[field] as number), 0);

/**
 * The owner's totals for one Lagos day: orders paid that day and kept, their revenue split into
 * food, packs, delivery and discount, refunds (paid orders later rejected or cancelled) on their
 * own, and breakdowns by fulfilment, source and payment channel. Each channel line also has the
 * money that arrived on it, so the counter lines add up to /counter/totals.
 */
export const dailyReport = async (db: Executor, date: string): Promise<DailyReport> => {
  let range: { start: Date; end: Date };
  try {
    range = lagosDayRangeUtc(date);
  } catch {
    throw new AppError('VALIDATION_ERROR', { field: 'date', message: 'That day does not exist.' });
  }
  const groups = await paidOrderGroups(db, range.start, range.end);
  const kept = groups.filter((g) => !g.refunded);
  const refunded = groups.filter((g) => g.refunded);
  const line = ({ count, revenueKobo }: Line) => ({ count, revenueKobo });
  return {
    date,
    orders: sumOf(kept, 'count'),
    revenueKobo: sumOf(kept, 'totalKobo'),
    subtotalKobo: sumOf(kept, 'subtotalKobo'),
    packFeeKobo: sumOf(kept, 'packFeeKobo'),
    deliveryFeeKobo: sumOf(kept, 'deliveryFeeKobo'),
    discountKobo: sumOf(kept, 'discountKobo'),
    refunds: { count: sumOf(refunded, 'count'), totalKobo: sumOf(refunded, 'totalKobo') },
    byFulfilment: rollUp(groups, (g) => g.fulfilmentType).map(([fulfilmentType, l]) => ({
      fulfilmentType,
      ...line(l),
    })),
    bySource: rollUp(groups, (g) => g.source).map(([source, l]) => ({ source, ...line(l) })),
    byPaymentChannel: rollUp(groups, (g) => `${g.provider}|${g.channel}`).map(([key, l]) => {
      const [provider = '', channel = ''] = key.split('|');
      return { provider, channel, ...l };
    }),
    unsentAlerts: await countUnsentAlerts(db),
  };
};
