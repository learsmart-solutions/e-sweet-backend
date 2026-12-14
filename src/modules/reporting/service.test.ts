import { describe, expect, it } from 'vitest';
import type { DailyReport } from './schemas';
import { formatOwnerReport } from './service';

const empty: DailyReport = {
  date: '2026-12-07',
  orders: 0,
  revenueKobo: 0,
  subtotalKobo: 0,
  packFeeKobo: 0,
  deliveryFeeKobo: 0,
  discountKobo: 0,
  refunds: { count: 0, totalKobo: 0 },
  byFulfilment: [],
  bySource: [],
  byPaymentChannel: [],
  unsentAlerts: 0,
};

const busy: DailyReport = {
  ...empty,
  orders: 3,
  revenueKobo: 960_000,
  subtotalKobo: 800_000,
  packFeeKobo: 60_000,
  deliveryFeeKobo: 100_000,
  discountKobo: 0,
  refunds: { count: 1, totalKobo: 310_000 },
  byFulfilment: [
    { fulfilmentType: 'pickup', count: 2, revenueKobo: 620_000 },
    { fulfilmentType: 'delivery', count: 1, revenueKobo: 340_000 },
  ],
  bySource: [
    { source: 'web', count: 2, revenueKobo: 650_000 },
    { source: 'walk_in_counter', count: 1, revenueKobo: 310_000 },
  ],
  byPaymentChannel: [
    {
      provider: 'paystack',
      channel: 'card',
      count: 2,
      revenueKobo: 650_000,
      receivedKobo: 960_000,
    },
    {
      provider: 'manual',
      channel: 'bank_transfer',
      count: 1,
      revenueKobo: 310_000,
      receivedKobo: 320_000,
    },
  ],
};

describe('formatOwnerReport', () => {
  it("names the day in the subject and gives the day's totals, split and breakdowns", () => {
    const { subject, text } = formatOwnerReport(busy, { closed: false });
    expect(subject).toBe("e'sweet daily report: Mon 7 Dec 2026");
    for (const line of [
      'Orders: 3',
      'Sales: ₦9,600',
      '  Food: ₦8,000',
      '  Packs: ₦600',
      '  Delivery: ₦1,000',
      '  Discounts: ₦0',
      'Refunds (paid orders later rejected or cancelled): 1, ₦3,100',
      '  Pickup: 2 orders, ₦6,200',
      '  Delivery: 1 order, ₦3,400',
      '  Website: 2 orders, ₦6,500',
      '  Counter: 1 order, ₦3,100',
      '  Paystack card: 2 orders, ₦6,500 (received ₦9,600)',
      '  Counter bank transfer: 1 order, ₦3,100 (received ₦3,200)',
    ]) {
      expect(text.split('\n')).toContain(line);
    }
    expect(text).not.toContain('support alert');
  });

  it('says "No orders yesterday" on an empty day, and "Closed" when the store was closed', () => {
    expect(formatOwnerReport(empty, { closed: false }).text).toBe('No orders yesterday.');
    expect(formatOwnerReport(empty, { closed: true }).text).toBe('Closed yesterday.');
  });

  it('reports the day in full when there were orders, even on a day marked closed', () => {
    expect(formatOwnerReport(busy, { closed: true }).text).toContain('Orders: 3');
  });

  it('keeps the refunds line on a day with refunds but no kept orders', () => {
    const text = formatOwnerReport(
      { ...empty, refunds: { count: 1, totalKobo: 310_000 } },
      {
        closed: false,
      },
    ).text;
    expect(text).toContain('Orders: 0');
    expect(text).toContain('Refunds (paid orders later rejected or cancelled): 1, ₦3,100');
  });

  it('flags support alerts that have not gone out', () => {
    const text = formatOwnerReport({ ...busy, unsentAlerts: 2 }, { closed: false }).text;
    expect(text).toContain('2 support alerts have not been sent');
    expect(formatOwnerReport({ ...empty, unsentAlerts: 1 }, { closed: false }).text).toContain(
      '1 support alert has not been sent',
    );
  });
});
