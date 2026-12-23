import { createRoute } from '@hono/zod-openapi';
import { csrf } from '../../http/csrf';
import { createRouter, errorResponse, jsonBody } from '../../http/openapi';
import { noStore } from '../identity';
import { systemClock, type Clock } from '../../shared/time';
import { QuoteBody, QuoteSchema } from './schemas';
import { quote } from './service';

const quoteRoute = createRoute({
  method: 'post',
  path: '/checkout/quote',
  tags: ['Checkout'],
  summary: 'Price a bag (public): items, packs, delivery fee and total, all from the server',
  description:
    'Any price, fee or total in the request is ignored. Sold-out, archived or unknown items, a ' +
    'paused store and a closed store are refused.',
  request: { body: jsonBody(QuoteBody) },
  responses: {
    200: { description: 'The price.', content: { 'application/json': { schema: QuoteSchema } } },
    403: errorResponse('FORBIDDEN: not sent from one of our origins.'),
    409: errorResponse(
      'STORE_CLOSED, or ITEM_UNAVAILABLE: the dish (field items.<i>.menuItemId), a picked option ' +
        '(field items.<i>.optionIds) or a custom plate portion (field items.<i>.portionIds) is sold out or off the menu.',
    ),
    422: errorResponse(
      'VALIDATION_ERROR, or OPTIONS_INVALID (field items.<i>.optionIds): a pick not offered for the ' +
        'dish, or too few or too many picks for one of its groups (the message names the group).',
    ),
  },
});

export const checkoutRoutes = (deps: { clock?: Clock } = {}) => {
  const routes = createRouter();
  const clock = deps.clock ?? systemClock;
  routes.use('/checkout/*', noStore());
  routes.use('/checkout/*', csrf());

  routes.openapi(quoteRoute, async (c) =>
    c.json(await quote(await c.var.getDb(), clock, c.req.valid('json')), 200),
  );
  return routes;
};
