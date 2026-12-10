import { describe, expect, it } from 'vitest';
import { compose } from './service';

describe('compose', () => {
  it('tells the customer the order code and call-out number', () => {
    const confirmed = compose('order_confirmed', { orderCode: 'ES-123456', callNumber: 19 });
    expect(confirmed.subject).toContain('ES-123456');
    expect(confirmed.text).toContain('call-out number is 19');
    const ready = compose('order_ready_for_pickup', { orderCode: 'ES-123456', callNumber: 19 });
    expect(ready.text).toContain('give number 19');
    const onItsWay = compose('order_out_for_delivery', { orderCode: 'ES-1' });
    expect(onItsWay.subject).toContain('on its way');
    expect(onItsWay.text).toContain('driver');
    expect(onItsWay.text).not.toContain('rider');
  });

  it('gives support the order, amount in naira, reference and reason', () => {
    const alert = compose('payment_needs_attention', {
      orderCode: 'ES-123456',
      amountKobo: 730000,
      reference: 'ESP-abc',
      reason: 'PAID_AFTER_EXPIRY',
    });
    expect(alert.subject).toBe('Payment needs attention: order ES-123456');
    expect(alert.text).toContain('₦7,300');
    expect(alert.text).toContain('ESP-abc');
    expect(alert.text).toContain('expired');
  });

  it('says how a refunded order was paid: reference, method and amount next to the total', () => {
    const counter = compose('payment_needs_attention', {
      orderCode: 'ES-1',
      amountKobo: 630000,
      reason: 'CANCELLED_AFTER_PAYMENT',
      paidKobo: 630000,
      paidProvider: 'manual',
      paidChannel: 'cash',
      reference: 'MAN-1',
    });
    expect(counter.text).toContain('Order total: ₦6,300');
    expect(counter.text).toContain('Paid: ₦6,300 at the counter (cash)');
    expect(counter.text).toContain('Reference: MAN-1');

    const paystack = compose('payment_needs_attention', {
      orderCode: 'ES-2',
      amountKobo: 730000,
      reason: 'REJECTED_AFTER_PAYMENT',
      paidKobo: 730000,
      paidProvider: 'paystack',
      paidChannel: 'card',
      reference: 'ESP-abc',
    });
    expect(paystack.text).toContain('Paid: ₦7,300 by Paystack (card)');
    expect(paystack.text).toContain('Reference: ESP-abc');
  });

  it("says a delivery failed, with the staff's note", () => {
    const failed = compose('payment_needs_attention', {
      orderCode: 'ES-3',
      amountKobo: 730000,
      reason: 'DELIVERY_FAILED_AFTER_PAYMENT',
      note: 'Customer unreachable',
    });
    expect(failed.text).toContain('could not be delivered');
    expect(failed.text).toContain('Staff note: Customer unreachable');

    const noNote = compose('payment_needs_attention', {
      orderCode: 'ES-4',
      amountKobo: 730000,
      reason: 'PAID_AFTER_EXPIRY',
    });
    expect(noNote.text).not.toContain('Staff note');
  });
});
