import type { FulfilmentType, OrderStatus } from './tables';

/** Statuses an order never leaves. */
export const TERMINAL_STATUSES: readonly OrderStatus[] = [
  'completed',
  'cancelled',
  'rejected',
  'expired',
];

/**
 * The allowed moves between the statuses in ORDER_STATUSES (tables.ts). A failed delivery,
 * out_for_delivery → cancelled, was agreed on #19 and #21. A move listed for only one fulfilment
 * type names it; anything not here is refused. Who may make a move is checked by the route making
 * it.
 */
const MOVES: Record<OrderStatus, readonly (OrderStatus | [OrderStatus, FulfilmentType])[]> = {
  awaiting_payment: ['received', 'cancelled', 'expired'],
  received: ['preparing', 'rejected', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: [['out_for_delivery', 'delivery'], ['completed', 'pickup'], 'cancelled'],
  out_for_delivery: [
    ['completed', 'delivery'],
    ['cancelled', 'delivery'],
  ],
  completed: [],
  cancelled: [],
  rejected: [],
  expired: [],
};

/** Whether an order of this fulfilment type may move from one status to another. */
export const canMove = (from: OrderStatus, to: OrderStatus, fulfilmentType: FulfilmentType) =>
  MOVES[from].some((move) =>
    typeof move === 'string' ? move === to : move[0] === to && move[1] === fulfilmentType,
  );

/** Moves to these statuses must give a reason. */
export const needsReason = (to: OrderStatus): boolean => to === 'cancelled' || to === 'rejected';
