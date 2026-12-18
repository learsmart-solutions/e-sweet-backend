import { describe, expect, it } from 'vitest';
import { OrderSchema } from '../orders';
import { ReceiptSchema } from './schemas';

// The admin dashboard prints receipts from this shape: its field names are a contract.
describe('ReceiptSchema', () => {
  const order = {
    code: 'ES-048213',
    callNumber: 19,
    status: 'completed',
    fulfilmentType: 'pickup',
    scheduledFor: null,
    placedAt: '2026-12-07T11:00:00.000Z',
    customerName: 'Tunde',
    phone: '+2348031234567',
    address: null,
    kitchenNote: null,
    items: [
      {
        menuItemId: '11111111-1111-4111-8111-111111111111',
        name: 'Party jollof rice',
        unitPriceKobo: 250000,
        quantity: 2,
        lineTotalKobo: 500000,
        note: null,
        options: [],
      },
    ],
    subtotalKobo: 500000,
    packCount: 2,
    packUnitFeeKobo: 40000,
    packFeeKobo: 80000,
    deliveryFeeKobo: 0,
    discountKobo: 0,
    totalKobo: 580000,
    history: [{ status: 'received', at: '2026-12-07T11:05:00.000Z' }],
    message: null,
  };
  const receipt = {
    ...order,
    source: 'walk_in_counter',
    paidAt: '2026-12-07T11:05:00.000Z',
    payment: {
      provider: 'manual',
      channel: 'cash',
      reference: null,
      cardLast4: null,
      amountReceivedKobo: 1_000_000,
      feesKobo: null,
    },
    servedBy: { name: 'Bisi Till' },
  };

  it('is every Order field plus source, paidAt, payment and servedBy', () => {
    expect(Object.keys(ReceiptSchema.shape).sort()).toEqual(
      [...Object.keys(OrderSchema.shape), 'source', 'paidAt', 'payment', 'servedBy'].sort(),
    );
    expect(Object.keys(ReceiptSchema.shape.payment.unwrap().shape)).toEqual([
      'provider',
      'channel',
      'reference',
      'cardLast4',
      'amountReceivedKobo',
      'feesKobo',
    ]);
    expect(Object.keys(ReceiptSchema.shape.servedBy.unwrap().shape)).toEqual(['name']);
  });

  it('accepts a counter receipt and a Paystack one, and null payment and servedBy', () => {
    expect(ReceiptSchema.safeParse(receipt).success).toBe(true);
    expect(
      ReceiptSchema.safeParse({
        ...receipt,
        source: 'web',
        payment: {
          provider: 'paystack',
          channel: 'card',
          reference: 'ESP-0f8e2c1a-1111-4222-8333-444455556666',
          cardLast4: null,
          amountReceivedKobo: null,
          feesKobo: 22750,
        },
        servedBy: null,
      }).success,
    ).toBe(true);
    expect(ReceiptSchema.safeParse({ ...receipt, payment: null, paidAt: null }).success).toBe(true);
  });

  it('refuses an unknown source or provider, and drops anything but the staff name', () => {
    expect(ReceiptSchema.safeParse({ ...receipt, source: 'phone' }).success).toBe(false);
    expect(
      ReceiptSchema.safeParse({ ...receipt, payment: { ...receipt.payment, provider: 'stripe' } })
        .success,
    ).toBe(false);
    const parsed = ReceiptSchema.parse({
      ...receipt,
      servedBy: { name: 'Bisi Till', email: 'bisi@esweet.test', role: 'attendant', id: 'x' },
    });
    expect(parsed.servedBy).toEqual({ name: 'Bisi Till' });
  });
});
