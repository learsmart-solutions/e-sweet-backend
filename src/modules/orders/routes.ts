import { createRoute } from '@hono/zod-openapi';
import { csrf } from '../../http/csrf';
import { createRouter, errorResponse, jsonBody, validationHook } from '../../http/openapi';
import { noStore, requireCompleteProfile, requireCustomer } from '../identity';
import { AppError } from '../../shared/errors';
import { systemClock, type Clock } from '../../shared/time';
import {
  CreateOrderBody,
  IdempotencyKeyHeader,
  OrderCodeParam,
  OrderListSchema,
  OrderSchema,
} from './schemas';
import { createWebOrder, getCustomerOrder, listCustomerOrders } from './service';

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
    409: errorResponse('STORE_CLOSED, or ITEM_UNAVAILABLE (field items.<i>.menuItemId).'),
    422: errorResponse('VALIDATION_ERROR, INVALID_PHONE or IDEMPOTENCY_KEY_REUSED.'),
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
  return routes;
};
