import { createRoute } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { csrf } from '../../http/csrf';
import { createRouter, errorResponse, jsonBody, type AppEnv } from '../../http/openapi';
import { noStore, requireRole, requireStaff, type Staff, type StaffRole } from '../identity';
import { OrderCodeParam } from '../orders';
import { AppError } from '../../shared/errors';
import { BoardOrderSchema, BoardQuery, BoardSchema, ReasonBody, ReceiptSchema } from './schemas';
import { getBoard, getReceipt, moveOrder, type BoardAction } from './service';

const staffAuth = [{ staffSession: [] }];
const json = <T>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

/**
 * Who may make each move, as the shop runs it (agreed on #21): the attendant sends an order to the
 * kitchen (accept) or turns it away, the chef does too and marks it ready; the driver's
 * "Picked up" is out-for-delivery, and only drivers deliver or report a failed delivery; pickup
 * orders are handed over at the counter by the attendant.
 */
const MOVE_ROLES: Record<BoardAction, [StaffRole, ...StaffRole[]]> = {
  accept: ['attendant', 'chef', 'admin'],
  reject: ['attendant', 'chef', 'admin'],
  ready: ['chef', 'admin'],
  'out-for-delivery': ['driver', 'admin'],
  delivered: ['driver', 'admin'],
  'delivery-failed': ['driver', 'admin'],
  collected: ['attendant', 'admin'],
  cancel: ['attendant', 'chef', 'admin'],
};

const SUMMARIES: Record<BoardAction, string> = {
  accept: 'Accept a paid order and start preparing it (received → preparing)',
  ready: 'Mark an order ready (preparing → ready)',
  reject: 'Reject a paid order, with a reason (received → rejected)',
  'out-for-delivery': 'Send a delivery order out (ready → out_for_delivery)',
  delivered: 'Mark a delivery order delivered (out_for_delivery → completed)',
  collected: 'Hand over a pickup order (ready → completed)',
  'delivery-failed':
    'A delivery that could not be made, with a reason (out_for_delivery → cancelled)',
  cancel: 'Cancel an order being prepared or ready, with a reason (preparing | ready → cancelled)',
};

/** The signed-in staff member; requireStaff has run. */
const staffOf = (c: Context<AppEnv>): Staff => {
  const staff = c.get('staff');
  if (!staff) throw new AppError('UNAUTHENTICATED');
  return staff;
};

const boardRoute = createRoute({
  method: 'get',
  path: '/kitchen/orders',
  tags: ['Kitchen'],
  summary: 'The staff board: paid orders still in progress',
  description:
    'Poll with `since` set to the last answer’s version: 304 (no body) while nothing has changed. ' +
    'Any staff role. Contact details by role: admin sees the phone and (on delivery orders) the ' +
    'address; the attendant the phone; a driver both, only on deliveries they picked up; the chef ' +
    'neither. A driver does not see other drivers’ deliveries once they have left.',
  security: staffAuth,
  middleware: [noStore(), requireStaff()] as const,
  request: { query: BoardQuery },
  responses: {
    200: json(BoardSchema, 'The board.'),
    304: { description: 'Nothing has changed since `since`.' },
    401: errorResponse('UNAUTHENTICATED'),
    422: errorResponse('VALIDATION_ERROR (field since).'),
  },
});

const receiptRoute = createRoute({
  method: 'get',
  path: '/kitchen/orders/{code}/receipt',
  tags: ['Kitchen'],
  summary: 'The receipt for a paid order, web or walk-in, to print or show',
  description:
    'Roles: attendant, admin. The order as it was placed and priced, how it was paid and who ' +
    'served it; phone and address included (the receipt goes to the customer). A paid order ' +
    'later rejected or cancelled still has a receipt: its status says so.',
  security: staffAuth,
  middleware: [noStore(), requireStaff(), requireRole('attendant', 'admin')] as const,
  request: { params: OrderCodeParam },
  responses: {
    200: json(ReceiptSchema, 'The receipt.'),
    401: errorResponse('UNAUTHENTICATED'),
    403: errorResponse('FORBIDDEN: not attendant or admin.'),
    404: errorResponse('NOT_FOUND: no such order, or it was never paid.'),
    422: errorResponse('VALIDATION_ERROR (field code).'),
  },
});

const moveResponses = {
  200: json(BoardOrderSchema, 'Moved; the order as it is now.'),
  401: errorResponse('UNAUTHENTICATED'),
  403: errorResponse('FORBIDDEN: not this role’s move, or not sent from one of our origins.'),
  404: errorResponse('NOT_FOUND'),
  409: errorResponse(
    'INVALID_STATE_TRANSITION: the order is not where this move starts (already moved, unpaid, ' +
      'or a pickup/delivery mismatch).',
  ),
  422: errorResponse('VALIDATION_ERROR (field code or reason).'),
};

/** The moves that need no reason. */
const MOVES = ['accept', 'ready', 'out-for-delivery', 'delivered', 'collected'] as const;

const moveRoute = (action: (typeof MOVES)[number]) =>
  createRoute({
    method: 'post',
    path: `/kitchen/orders/{code}/${action}`,
    tags: ['Kitchen'],
    summary: SUMMARIES[action],
    description: `Roles: ${MOVE_ROLES[action].join(', ')}.`,
    security: staffAuth,
    middleware: [noStore(), csrf(), requireStaff(), requireRole(...MOVE_ROLES[action])] as const,
    request: { params: OrderCodeParam },
    responses: moveResponses,
  });

type ReasonAction = 'reject' | 'delivery-failed' | 'cancel';

const REASON_NOTES: Record<ReasonAction, string> = {
  reject: 'A paid web order that is rejected must be refunded in the Paystack dashboard.',
  'delivery-failed':
    'For delivery orders only. The order leaves the board; a paid order must be refunded in the ' +
    'Paystack dashboard.',
  cancel:
    'The order leaves the board. Before the kitchen accepts it, reject instead; once it is out ' +
    'for delivery, use delivery-failed. A paid order must be refunded in the Paystack dashboard.',
};

const reasonRoute = (action: ReasonAction) =>
  createRoute({
    method: 'post',
    path: `/kitchen/orders/{code}/${action}`,
    tags: ['Kitchen'],
    summary: SUMMARIES[action],
    description: `Roles: ${MOVE_ROLES[action].join(', ')}. ${REASON_NOTES[action]}`,
    security: staffAuth,
    middleware: [noStore(), csrf(), requireStaff(), requireRole(...MOVE_ROLES[action])] as const,
    request: { params: OrderCodeParam, body: jsonBody(ReasonBody) },
    responses: moveResponses,
  });

/** The staff board and the moves made from it. Every guard is on its route, never the router. */
export const kitchenRoutes = () => {
  const routes = createRouter();

  routes.openapi(boardRoute, async (c) => {
    const board = await getBoard(await c.var.getDb(), staffOf(c), c.req.valid('query').since);
    if (!board) return c.body(null, 304);
    return c.json(board, 200);
  });

  routes.openapi(receiptRoute, async (c) =>
    c.json(await getReceipt(await c.var.getDb(), c.req.valid('param').code), 200),
  );

  for (const action of MOVES) {
    routes.openapi(moveRoute(action), async (c) =>
      c.json(
        await moveOrder(await c.var.getDb(), staffOf(c), c.req.valid('param').code, action),
        200,
      ),
    );
  }

  for (const action of ['reject', 'delivery-failed', 'cancel'] as const) {
    routes.openapi(reasonRoute(action), async (c) =>
      c.json(
        await moveOrder(
          await c.var.getDb(),
          staffOf(c),
          c.req.valid('param').code,
          action,
          c.req.valid('json').reason,
        ),
        200,
      ),
    );
  }

  return routes;
};
