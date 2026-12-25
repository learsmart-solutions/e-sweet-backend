import { createRoute, z } from '@hono/zod-openapi';
import { csrf } from '../../http/csrf';
import { createRouter, errorResponse, jsonBody, validationHook } from '../../http/openapi';
import {
  noStore,
  requireCompleteProfile,
  requireCustomer,
  requireRole,
  requireStaff,
  type Staff,
} from '../identity';
import { AppError } from '../../shared/errors';
import { systemClock, type Clock } from '../../shared/time';
import {
  CancelOrderBody,
  CreateCounterOrderBody,
  CreateOrderBody,
  IdempotencyKeyHeader,
  OrderCodeParam,
  OrderListSchema,
  OrderSchema,
} from './schemas';
import {
  cancelCounterOrder,
  createCounterOrder,
  createWebOrder,
  getCounterOrder,
  getCustomerOrder,
  listCustomerOrders,
  listUnpaidCounterOrders,
} from './service';

const sessionAuth = [{ customerSession: [] }];
const json = <T>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

const createOrderRoute = createRoute({
  method: 'post',
  path: '/orders',
  tags: ['Orders'],
  summary: 'Place an order (awaiting payment); safe to retry with the same Idempotency-Key',
  description:
    'Prices come from the server only. Retrying with the same key and body returns the same ' +
    'order (200, Idempotent-Replayed: true); the same key with a different body is refused.',
  security: sessionAuth,
  middleware: [requireCustomer(), requireCompleteProfile()] as const,
  request: { headers: IdempotencyKeyHeader, body: jsonBody(CreateOrderBody) },
  responses: {
    201: json(OrderSchema, 'Placed; pay next.'),
    200: json(OrderSchema, 'A retry: the order placed earlier with this key.'),
    401: errorResponse('UNAUTHENTICATED'),
    403: errorResponse('PROFILE_INCOMPLETE, or FORBIDDEN (not sent from one of our origins).'),
    409: errorResponse(
      'STORE_CLOSED, or ITEM_UNAVAILABLE: the dish (field items.<i>.menuItemId), a picked option ' +
        '(field items.<i>.optionIds) or a custom plate portion (field items.<i>.portionIds) is sold out or off the menu.',
    ),
    422: errorResponse(
      'VALIDATION_ERROR, INVALID_PHONE, IDEMPOTENCY_KEY_REUSED, or OPTIONS_INVALID (field ' +
        'items.<i>.optionIds): a pick not offered for the dish, or too few or too many for a group.',
    ),
  },
});

const getOrderRoute = createRoute({
  method: 'get',
  path: '/orders/{code}',
  tags: ['Orders'],
  summary: 'One of the signed-in customer’s orders',
  security: sessionAuth,
  middleware: [requireCustomer()] as const,
  request: { params: OrderCodeParam },
  responses: {
    200: json(OrderSchema, 'The order.'),
    401: errorResponse('UNAUTHENTICATED'),
    404: errorResponse('NOT_FOUND, also for another customer’s order.'),
  },
});

// ---- Counter (walk-in) orders: attendant and admin ----

const staffAuth = [{ staffSession: [] }];

const counterErrors = {
  401: errorResponse('UNAUTHENTICATED: no staff session.'),
  403: errorResponse('FORBIDDEN: not counter or admin staff, or not sent from our own origin.'),
};
const asCounterStaff = (staff: Staff) => ({ id: staff.id, role: staff.role });

const createCounterOrderRoute = createRoute({
  method: 'post',
  path: '/counter/orders',
  tags: ['Counter'],
  summary: 'Enter a walk-in order (pickup, awaiting payment); safe to retry with the same key',
  description:
    'Priced on the server. The order reaches the kitchen only once staff confirm the payment. ' +
    'Name and phone are optional.',
  security: staffAuth,
  middleware: [noStore(), csrf(), requireStaff(), requireRole('attendant', 'admin')] as const,
  request: { headers: IdempotencyKeyHeader, body: jsonBody(CreateCounterOrderBody) },
  responses: {
    201: json(OrderSchema, 'Entered; take the payment next.'),
    200: json(OrderSchema, 'A retry: the order entered earlier with this key.'),
    ...counterErrors,
    409: errorResponse(
      'STORE_CLOSED, or ITEM_UNAVAILABLE: the dish (field items.<i>.menuItemId), a picked option ' +
        '(field items.<i>.optionIds), a custom plate portion (field items.<i>.portionIds) or an ' +
        'extra portion (field items.<i>.extraPortionIds) is sold out or off the menu.',
    ),
    422: errorResponse(
      'VALIDATION_ERROR, INVALID_PHONE, IDEMPOTENCY_KEY_REUSED, or OPTIONS_INVALID (field ' +
        'items.<i>.optionIds): a pick not offered for the dish, or too few or too many for a group.',
    ),
  },
});

const listCounterOrdersRoute = createRoute({
  method: 'get',
  path: '/counter/orders',
  tags: ['Counter'],
  summary: 'Walk-in orders still waiting for their payment, oldest first',
  security: staffAuth,
  middleware: [noStore(), requireStaff(), requireRole('attendant', 'admin')] as const,
  responses: {
    200: json(z.object({ orders: z.array(OrderSchema) }), 'Up to 100 orders.'),
    ...counterErrors,
  },
});

const getCounterOrderRoute = createRoute({
  method: 'get',
  path: '/counter/orders/{code}',
  tags: ['Counter'],
  summary: 'One walk-in order',
  security: staffAuth,
  middleware: [noStore(), requireStaff(), requireRole('attendant', 'admin')] as const,
  request: { params: OrderCodeParam },
  responses: {
    200: json(OrderSchema, 'The order.'),
    ...counterErrors,
    404: errorResponse('NOT_FOUND, also for a web order.'),
  },
});

const cancelCounterOrderRoute = createRoute({
  method: 'post',
  path: '/counter/orders/{code}/cancel',
  tags: ['Counter'],
  summary: 'Cancel a walk-in order whose payment never came',
  security: staffAuth,
  middleware: [noStore(), csrf(), requireStaff(), requireRole('attendant', 'admin')] as const,
  request: { params: OrderCodeParam, body: jsonBody(CancelOrderBody) },
  responses: {
    200: json(OrderSchema, 'Cancelled.'),
    ...counterErrors,
    404: errorResponse('NOT_FOUND, also for a web order.'),
    409: errorResponse('ORDER_NOT_PAYABLE: it is no longer waiting for payment.'),
    422: errorResponse('VALIDATION_ERROR (field reason).'),
  },
});

const myOrdersRoute = createRoute({
  method: 'get',
  path: '/me/orders',
  tags: ['Orders'],
  summary: 'The signed-in customer’s recent orders, newest first',
  security: sessionAuth,
  middleware: [requireCustomer()] as const,
  responses: {
    200: json(OrderListSchema, 'Up to 50 orders.'),
    401: errorResponse('UNAUTHENTICATED'),
  },
});

/** A missing or malformed Idempotency-Key names the header as the field to blame. */
const headerHook: typeof validationHook = (result) => {
  if (!result.success && 'target' in result && result.target === 'header') {
    throw new AppError('VALIDATION_ERROR', {
      field: 'Idempotency-Key',
      message: 'Send an Idempotency-Key header holding a new UUID.',
    });
  }
  validationHook(result);
};

export const orderRoutes = (deps: { clock?: Clock } = {}) => {
  const routes = createRouter();
  const clock = deps.clock ?? systemClock;
  for (const path of ['/orders', '/orders/*', '/me/orders']) {
    routes.use(path, noStore());
    routes.use(path, csrf());
  }

  routes.openapi(
    createOrderRoute,
    async (c) => {
      const { order, replayed } = await createWebOrder(
        await c.var.getDb(),
        clock,
        c.get('customer')!,
        c.req.valid('header')['idempotency-key'],
        c.req.valid('json'),
      );
      if (replayed) {
        c.header('Idempotent-Replayed', 'true');
        return c.json(order, 200);
      }
      return c.json(order, 201);
    },
    headerHook,
  );

  routes.openapi(getOrderRoute, async (c) =>
    c.json(
      await getCustomerOrder(await c.var.getDb(), c.get('customer')!.id, c.req.valid('param').code),
      200,
    ),
  );

  routes.openapi(myOrdersRoute, async (c) =>
    c.json(await listCustomerOrders(await c.var.getDb(), c.get('customer')!.id), 200),
  );

  routes.openapi(
    createCounterOrderRoute,
    async (c) => {
      const { order, replayed } = await createCounterOrder(
        await c.var.getDb(),
        clock,
        asCounterStaff(c.get('staff')!),
        c.req.valid('header')['idempotency-key'],
        c.req.valid('json'),
      );
      if (replayed) {
        c.header('Idempotent-Replayed', 'true');
        return c.json(order, 200);
      }
      return c.json(order, 201);
    },
    headerHook,
  );
  routes.openapi(listCounterOrdersRoute, async (c) =>
    c.json({ orders: await listUnpaidCounterOrders(await c.var.getDb()) }, 200),
  );
  routes.openapi(getCounterOrderRoute, async (c) =>
    c.json(await getCounterOrder(await c.var.getDb(), c.req.valid('param').code), 200),
  );
  routes.openapi(cancelCounterOrderRoute, async (c) =>
    c.json(
      await cancelCounterOrder(
        await c.var.getDb(),
        asCounterStaff(c.get('staff')!),
        c.req.valid('param').code,
        c.req.valid('json').reason,
      ),
      200,
    ),
  );
  return routes;
};
