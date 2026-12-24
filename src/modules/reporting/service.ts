import { countUnsentAlerts, ownerReportQueued, queueOwnerReport } from '../notifications';
import { getStore } from '../settings';
import { AppError } from '../../shared/errors';
import { formatNaira, kobo } from '../../shared/money';
import {
  fixedClock,
  lagosDate,
  lagosDayRangeUtc,
  lagosWeekdayAndMinutes,
  type Clock,
} from '../../shared/time';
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

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULFILMENT_NAMES: Record<string, string> = { pickup: 'Pickup', delivery: 'Delivery' };
const SOURCE_NAMES: Record<string, string> = { web: 'Website', walk_in_counter: 'Counter' };
const PROVIDER_NAMES: Record<string, string> = { paystack: 'Paystack', manual: 'Counter' };
const CHANNEL_NAMES: Record<string, string> = { bank_transfer: 'bank transfer', ussd: 'USSD' };

/** "Mon 7 Dec 2026" for "2026-12-07". */
const dayName = (date: string) => {
  const day = new Date(`${date}T12:00:00Z`);
  return `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]} ${day.getUTCFullYear()}`;
};
const naira = (value: number) => formatNaira(kobo(value));
const orders = (count: number) => `${count} order${count === 1 ? '' : 's'}`;

/**
 * The owner's daily email for one day's report: totals, the food/packs/delivery split, refunds and
 * the breakdowns, nothing about any customer. A day without orders or refunds is one line, "Closed"
 * when the store had no opening hours that day. Support alerts that haven't gone out are flagged,
 * so nothing is lost quietly.
 */
export const formatOwnerReport = (
  report: DailyReport,
  { closed }: { closed: boolean },
): { subject: string; text: string } => {
  const subject = `e'sweet daily report: ${dayName(report.date)}`;
  const parts: string[] = [];
  if (report.orders === 0 && report.refunds.count === 0) {
    parts.push(closed ? 'Closed yesterday.' : 'No orders yesterday.');
  } else {
    parts.push(
      [
        `Orders: ${report.orders}`,
        `Sales: ${naira(report.revenueKobo)}`,
        `  Food: ${naira(report.subtotalKobo)}`,
        `  Packs: ${naira(report.packFeeKobo)}`,
        `  Delivery: ${naira(report.deliveryFeeKobo)}`,
        `  Discounts: ${naira(report.discountKobo)}`,
        `Refunds (paid orders later rejected or cancelled): ${report.refunds.count}, ${naira(report.refunds.totalKobo)}`,
      ].join('\n'),
    );
    const section = (title: string, lines: string[]) => {
      if (lines.length > 0) parts.push([`${title}:`, ...lines].join('\n'));
    };
    section(
      'By fulfilment',
      report.byFulfilment.map(
        (l) =>
          `  ${FULFILMENT_NAMES[l.fulfilmentType] ?? l.fulfilmentType}: ${orders(l.count)}, ${naira(l.revenueKobo)}`,
      ),
    );
    section(
      'By source',
      report.bySource.map(
        (l) =>
          `  ${SOURCE_NAMES[l.source] ?? l.source}: ${orders(l.count)}, ${naira(l.revenueKobo)}`,
      ),
    );
    section(
      'By payment',
      report.byPaymentChannel.map((l) => {
        const provider = PROVIDER_NAMES[l.provider] ?? l.provider;
        const channel = CHANNEL_NAMES[l.channel] ?? l.channel.replaceAll('_', ' ');
        return `  ${provider} ${channel}: ${orders(l.count)}, ${naira(l.revenueKobo)} (received ${naira(l.receivedKobo)})`;
      }),
    );
  }
  if (report.unsentAlerts > 0) {
    const n = report.unsentAlerts;
    parts.push(
      `${n} support alert${n === 1 ? ' has' : 's have'} not been sent. Check the support inbox and the email set-up.`,
    );
  }
  return { subject, text: parts.join('\n\n') };
};

/**
 * Daily job: queues the owner's email for yesterday (Lagos). It runs at 03:30, so late webhooks
 * have landed. The outbox key is the day, so running twice queues it once. Returns how many it
 * queued (0 or 1).
 */
export const queueOwnerDailyReport = async (db: Executor, clock: Clock): Promise<number> => {
  const date = lagosDate(new Date(clock.now().getTime() - 24 * 60 * 60 * 1000));
  const report = await dailyReport(db, date);
  // Noon that day: the store's hours for that weekday (as they are now).
  const store = await getStore(db, fixedClock(new Date(`${date}T11:00:00Z`)));
  const { subject, text } = formatOwnerReport(report, { closed: store.todayHours === null });
  return (await queueOwnerReport(db, { date, subject, text })) ? 1 : 0;
};

/** 03:30 in Lagos, when the daily job (02:30 UTC) queues yesterday's report. */
const DAILY_RUN_MINUTES = 3 * 60 + 30;

/**
 * Backup for the daily job, run with the payment jobs: Cloudflare doesn't retry a failed cron run, so
 * once it is past 03:30 in Lagos, yesterday's report is queued if it never was. Cheap when it was
 * (one lookup); the report's dedupe key makes a race with the daily job harmless. Returns 1 when
 * it queued the report.
 */
export const queueMissedOwnerReport = async (db: Executor, clock: Clock): Promise<number> => {
  const now = clock.now();
  if (lagosWeekdayAndMinutes(now).minutes < DAILY_RUN_MINUTES) return 0;
  const yesterday = lagosDate(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  if (await ownerReportQueued(db, yesterday)) return 0;
  return queueOwnerDailyReport(db, clock);
};
