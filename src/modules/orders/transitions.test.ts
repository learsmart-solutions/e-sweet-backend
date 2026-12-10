import { describe, expect, it } from 'vitest';
import { ORDER_STATUSES, type FulfilmentType, type OrderStatus } from './tables';
import { TERMINAL_STATUSES, canMove, needsReason } from './transitions';

// The allowed-moves table, written out in full. Any move not listed here must be refused.
const ALLOWED: Record<FulfilmentType, [OrderStatus, OrderStatus][]> = {
  pickup: [
    ['awaiting_payment', 'received'],
    ['awaiting_payment', 'cancelled'],
    ['awaiting_payment', 'expired'],
    ['received', 'preparing'],
    ['received', 'rejected'],
    ['received', 'cancelled'],
    ['preparing', 'ready'],
    ['preparing', 'cancelled'],
    ['ready', 'completed'],
    ['ready', 'cancelled'],
  ],
  delivery: [
    ['awaiting_payment', 'received'],
    ['awaiting_payment', 'cancelled'],
    ['awaiting_payment', 'expired'],
    ['received', 'preparing'],
    ['received', 'rejected'],
    ['received', 'cancelled'],
    ['preparing', 'ready'],
    ['preparing', 'cancelled'],
    ['ready', 'out_for_delivery'],
    ['ready', 'cancelled'],
    ['out_for_delivery', 'completed'],
    ['out_for_delivery', 'cancelled'],
  ],
};

describe('canMove', () => {
  for (const type of ['pickup', 'delivery'] as const) {
    describe(type, () => {
      const allowed = new Set(ALLOWED[type].map(([from, to]) => `${from}>${to}`));
      for (const from of ORDER_STATUSES) {
        for (const to of ORDER_STATUSES) {
          const expected = allowed.has(`${from}>${to}`);
          it(`${from} -> ${to}: ${expected ? 'allowed' : 'refused'}`, () => {
            expect(canMove(from, to, type)).toBe(expected);
          });
        }
      }
    });
  }

  it('lets nothing leave a terminal status', () => {
    for (const from of TERMINAL_STATUSES) {
      for (const to of ORDER_STATUSES) {
        expect(canMove(from, to, 'delivery')).toBe(false);
        expect(canMove(from, to, 'pickup')).toBe(false);
      }
    }
  });

  it('never skips payment: awaiting_payment cannot go straight to the kitchen', () => {
    expect(canMove('awaiting_payment', 'preparing', 'pickup')).toBe(false);
    expect(canMove('awaiting_payment', 'ready', 'delivery')).toBe(false);
    expect(canMove('awaiting_payment', 'completed', 'pickup')).toBe(false);
  });

  it('sends only delivery orders out, and completes a pickup order from ready', () => {
    expect(canMove('ready', 'out_for_delivery', 'pickup')).toBe(false);
    expect(canMove('ready', 'completed', 'delivery')).toBe(false);
  });
});

describe('needsReason', () => {
  it('is true for cancelled and rejected only', () => {
    for (const to of ORDER_STATUSES) {
      expect(needsReason(to)).toBe(to === 'cancelled' || to === 'rejected');
    }
  });
});
