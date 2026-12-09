import { describe, expect, it } from 'vitest';
import { compose } from './service';

describe('compose', () => {
  it('tells the customer the order code and call-out number', () => {
    const confirmed = compose('order_confirmed', { orderCode: 'ES-123456', callNumber: 19 });
    expect(confirmed.subject).toContain('ES-123456');
    expect(confirmed.text).toContain('call-out number is 19');
    const ready = compose('order_ready_for_pickup', { orderCode: 'ES-123456', callNumber: 19 });
    expect(ready.text).toContain('give number 19');
    expect(compose('order_out_for_delivery', { orderCode: 'ES-1' }).subject).toContain(
      'on its way',
    );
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
});
