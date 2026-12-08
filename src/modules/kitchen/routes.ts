import { createRoute } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { csrf } from '../../http/csrf';
import { createRouter, errorResponse, jsonBody, type AppEnv } from '../../http/openapi';
import { noStore, requireRole, requireStaff, type Staff, type StaffRole } from '../identity';
import { OrderCodeParam } from '../orders';
import { AppError } from '../../shared/errors';
import { BoardOrderSchema, BoardQuery, BoardSchema, RejectBody } from './schemas';
import { getBoard, moveOrder, type BoardAction } from './service';

const staffAuth = [{ staffSession: [] }];
const json = <T>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

/** Who may make each move (docs/decisions/2026-12-07-kitchen-board.md). */
const MOVE_ROLES: Record<BoardAction, [StaffRole, ...StaffRole[]]> = {
  accept: ['kitchen', 'admin'],
  ready: ['kitchen', 'admin'],
  reject: ['kitchen', 'admin'],
  'out-for-delivery': ['dispatcher', 'admin'],
  delivered: ['dispatcher', 'admin'],
  collected: ['counter', 'dispatcher', 'admin'],
};

const SUMMARIES: Record<BoardAction, string> = {
  accept: 'Accept a paid order and start preparing it (received → preparing)',
  ready: 'Mark an order ready (preparing → ready)',
  reject: 'Reject a paid order, with a reason (received → rejected)',
  'out-for-delivery': 'Send a delivery order out (ready → out_for_delivery)',
  delivered: 'Mark a delivery order delivered (out_for_delivery → completed)',
  collected: 'Hand over a pickup order (ready → completed)',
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
    'Any staff role. Phone and address are filled in for dispatcher and admin only.',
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

const moveRoute = (action: Exclude<BoardAction, 'reject'>) =>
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

const rejectRoute = createRoute({
  method: 'post',
  path: '/kitchen/orders/{code}/reject',
  tags: ['Kitchen'],
  summary: SUMMARIES.reject,
  description:
    `Roles: ${MOVE_ROLES.reject.join(', ')}. A paid web order that is rejected must be refunded ` +
    'in the Paystack dashboard.',
  security: staffAuth,
  middleware: [noStore(), csrf(), requireStaff(), requireRole(...MOVE_ROLES.reject)] as const,
  request: { params: OrderCodeParam, body: jsonBody(RejectBody) },
  responses: moveResponses,
});

const MOVES = ['accept', 'ready', 'out-for-delivery', 'delivered', 'collected'] as const;

/** The staff board and the moves made from it. Every guard is on its route, never the router. */
export const kitchenRoutes = () => {
  const routes = createRouter();

  routes.openapi(boardRoute, async (c) => {
    const board = await getBoard(await c.var.getDb(), staffOf(c).role, c.req.valid('query').since);
    if (!board) return c.body(null, 304);
    return c.json(board, 200);
  });

  for (const action of MOVES) {
    routes.openapi(moveRoute(action), async (c) =>
      c.json(
        await moveOrder(await c.var.getDb(), staffOf(c), c.req.valid('param').code, action),
        200,
      ),
    );
  }

  routes.openapi(rejectRoute, async (c) =>
    c.json(
      await moveOrder(
        await c.var.getDb(),
        staffOf(c),
        c.req.valid('param').code,
        'reject',
        c.req.valid('json').reason,
      ),
      200,
    ),
  );

  return routes;
};
