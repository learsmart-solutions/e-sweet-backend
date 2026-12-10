import { createRoute } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { csrf } from '../../http/csrf';
import { createRouter, errorResponse, jsonBody, type AppEnv } from '../../http/openapi';
import { OrderSchema } from '../orders';
import { noStore, requireCustomer, requireRole, requireStaff } from '../identity';
import { paystackSecretKeyOf } from '../../shared/config';
import { AppError } from '../../shared/errors';
import { logger } from '../../shared/logger';
import type { PaystackGateway } from './gateway';
import {
  ChargeSuccessData,
  CheckoutSchema,
  ConfirmManualPaymentBody,
  CounterTotalsQuery,
  CounterTotalsSchema,
  PayOrderParam,
  PaymentStateSchema,
  PaystackWebhookBody,
  WebhookAckSchema,
} from './schemas';
import {
  confirmManualPayment,
  counterTotals,
  getPaymentState,
  receivePaystackEvent,
  startCheckout,
} from './service';
import { verifyPaystackSignature } from './signature';

const sessionAuth = [{ customerSession: [] }];
const json = <T>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

/** Paystack's webhook bodies are a few kilobytes; anything far larger is not from Paystack. */
const MAX_WEBHOOK_BYTES = 64 * 1024;

const payRoute = createRoute({
  method: 'post',
  path: '/orders/{code}/pay',
  tags: ['Payments'],
  summary: 'Start paying for an order on Paystack; a second tap returns the same checkout',
  description:
    'Charges the order total the server computed. Send the customer to authorizationUrl. The ' +
    'order moves to received only when Paystack confirms the payment to the server. ' +
    'Return page: after paying, Paystack sends the customer to /orders/{code} on the site they ' +
    'paid from, adding ?trxref=<reference>&reference=<reference>. That page calls ' +
    'GET /api/orders/{code}/payment (every 2–3 s, for up to about a minute) until orderStatus ' +
    'leaves awaiting_payment, showing "Confirming your payment…" meanwhile. The query parameters ' +
    'are for display only; the server never trusts them.',
  security: sessionAuth,
  middleware: [noStore(), csrf(), requireCustomer()] as const,
  request: { params: PayOrderParam },
  responses: {
    200: json(CheckoutSchema, 'The checkout to send the customer to.'),
    401: errorResponse('UNAUTHENTICATED'),
    403: errorResponse('FORBIDDEN (not sent from our site).'),
    404: errorResponse('NOT_FOUND, also for another customer’s order.'),
    409: errorResponse(
      'ORDER_NOT_PAYABLE (no longer awaiting payment), or PAYMENT_IN_PROGRESS (another tap is ' +
        'setting up the checkout: try again in a moment).',
    ),
    503: errorResponse('DEPENDENCY_UNAVAILABLE: Paystack could not be reached. Try again.'),
  },
});

const paymentStateRoute = createRoute({
  method: 'get',
  path: '/orders/{code}/payment',
  tags: ['Payments'],
  summary: 'Where an order’s payment stands; call it when the customer is back from Paystack',
  description:
    'While the order awaits payment, the server asks Paystack first, so a payment made a moment ' +
    'ago is recorded even if Paystack’s webhook has not arrived yet.',
  security: sessionAuth,
  middleware: [noStore(), requireCustomer()] as const,
  request: { params: PayOrderParam },
  responses: {
    200: json(PaymentStateSchema, 'The order’s status and its latest payment’s status.'),
    401: errorResponse('UNAUTHENTICATED'),
    404: errorResponse('NOT_FOUND, also for another customer’s order.'),
  },
});

const webhookRoute = createRoute({
  method: 'post',
  path: '/payments/paystack/webhook',
  tags: ['Payments'],
  summary: 'Paystack’s webhook (server to server; not for the website)',
  description:
    'Accepted only with a valid x-paystack-signature over the raw body. charge.success is ' +
    'stored once and checked with Paystack’s Verify before any order is paid.',
  responses: {
    200: json(
      WebhookAckSchema,
      'Received, also for events we ignore and signed bodies we cannot read (those are logged).',
    ),
    401: errorResponse('UNAUTHENTICATED: missing or wrong signature.'),
    413: errorResponse('PAYLOAD_TOO_LARGE'),
  },
});

const staffAuth = [{ staffSession: [] }];
const counterErrors = {
  401: errorResponse('UNAUTHENTICATED: no staff session.'),
  403: errorResponse('FORBIDDEN: not counter or admin staff, or not sent from our own origin.'),
};

const confirmManualRoute = createRoute({
  method: 'post',
  path: '/counter/orders/{code}/confirm-payment',
  tags: ['Counter'],
  summary: 'Confirm a walk-in order is paid, once the money shows on the POS or bank app',
  description:
    'Never from the customer’s phone screen. Records the payment and sends the order to the ' +
    'kitchen with its call-out number.',
  security: staffAuth,
  middleware: [noStore(), csrf(), requireStaff(), requireRole('attendant', 'admin')] as const,
  request: { params: PayOrderParam, body: jsonBody(ConfirmManualPaymentBody) },
  responses: {
    200: json(OrderSchema, 'Paid; the order is with the kitchen.'),
    ...counterErrors,
    404: errorResponse('NOT_FOUND, also for a web order.'),
    409: errorResponse('ORDER_NOT_PAYABLE: already paid, cancelled or expired.'),
    422: errorResponse(
      'AMOUNT_BELOW_TOTAL or AMOUNT_ABOVE_TOTAL (field amountReceivedKobo), or VALIDATION_ERROR.',
    ),
  },
});

const counterTotalsRoute = createRoute({
  method: 'get',
  path: '/counter/totals',
  tags: ['Counter'],
  summary: 'Counter money confirmed on a Lagos day, by channel and staff member',
  description: 'For the end-of-day check against the POS and bank statement.',
  security: staffAuth,
  middleware: [noStore(), requireStaff(), requireRole('attendant', 'admin')] as const,
  request: { query: CounterTotalsQuery },
  responses: {
    200: json(CounterTotalsSchema, 'The day’s totals.'),
    ...counterErrors,
    422: errorResponse('VALIDATION_ERROR (field date).'),
  },
});

/** Reads the body as bytes, refusing anything larger than `max` without reading it all. */
const readRawBody = async (c: Context<AppEnv>, max: number): Promise<Uint8Array> => {
  const declared = Number(c.req.header('Content-Length') ?? '0');
  if (declared > max) throw new AppError('PAYLOAD_TOO_LARGE');
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.byteLength > max) throw new AppError('PAYLOAD_TOO_LARGE');
  return bytes;
};

export const paymentRoutes = (deps: { paystack: (env: Env) => PaystackGateway }) => {
  const routes = createRouter();

  routes.openapi(payRoute, async (c) =>
    c.json(
      await startCheckout(
        await c.var.getDb(),
        deps.paystack(c.env),
        c.get('customer')!,
        c.req.valid('param').code,
        // csrf() has checked that the browser's Origin is this one.
        new URL(c.req.url).origin,
      ),
      200,
    ),
  );

  routes.openapi(paymentStateRoute, async (c) =>
    c.json(
      await getPaymentState(
        await c.var.getDb(),
        deps.paystack(c.env),
        c.get('customer')!.id,
        c.req.valid('param').code,
      ),
      200,
    ),
  );

  // No csrf() and no session: Paystack sends no Origin or cookie, and is authenticated by the
  // signature over the exact bytes it sent, read before any JSON parsing.
  routes.openapi(webhookRoute, async (c) => {
    const raw = await readRawBody(c, MAX_WEBHOOK_BYTES);
    const signed = await verifyPaystackSignature(
      raw,
      c.req.header('x-paystack-signature'),
      paystackSecretKeyOf(c.env),
    );
    if (!signed) {
      logger.warn({ event: 'webhook_signature_refused' });
      throw new AppError('UNAUTHENTICATED');
    }
    // Signed, so it is from Paystack: anything we can't read is logged and acknowledged, since a
    // non-200 makes Paystack resend it for days.
    const ignored = () => {
      logger.warn({ event: 'webhook_unreadable' });
      return c.json({ received: true as const }, 200);
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return ignored();
    }
    const body = PaystackWebhookBody.safeParse(parsed);
    if (!body.success) return ignored();
    // Only charge.success pays an order; any other event is acknowledged so Paystack stops sending it.
    if (body.data.event === 'charge.success') {
      const data = ChargeSuccessData.safeParse(body.data.data);
      if (!data.success) return ignored();
      await receivePaystackEvent(await c.var.getDb(), deps.paystack(c.env), {
        type: body.data.event,
        reference: data.data.reference,
        amountKobo: data.data.amount ?? null,
        currency: data.data.currency ?? null,
      });
    }
    return c.json({ received: true as const }, 200);
  });

  routes.openapi(confirmManualRoute, async (c) => {
    const staff = c.get('staff')!;
    return c.json(
      await confirmManualPayment(
        await c.var.getDb(),
        { id: staff.id, role: staff.role },
        c.req.valid('param').code,
        c.req.valid('json'),
      ),
      200,
    );
  });

  routes.openapi(counterTotalsRoute, async (c) =>
    c.json(await counterTotals(await c.var.getDb(), c.req.valid('query').date), 200),
  );

  return routes;
};
