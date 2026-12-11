import { describe, expect, it } from 'vitest';
import { PaystackApi } from './paystack';

// A made-up key of the right shape; not a real one.
const KEY = `sk_test_${'k'.repeat(40)}`;

type Seen = { url: string; init: RequestInit };

/** A fetch that records the request and answers with the given status and JSON body. */
const answering = (status: number, body: unknown) => {
  const seen: Seen[] = [];
  const send: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { seen, send };
};

const request = {
  email: 'someone@esweet.test',
  amountKobo: 730000,
  reference: 'ESP-0f8e2c1a-1111-4222-8333-444455556666',
  callbackUrl: 'https://esweet.test/settings/orders/ES-123456',
  metadata: { orderCode: 'ES-123456' },
};

describe('PaystackApi.initialize', () => {
  it('posts the amount in kobo, NGN, our reference and the return link, with the key as Bearer', async () => {
    const { seen, send } = answering(200, {
      status: true,
      message: 'Authorization URL created',
      data: {
        authorization_url: 'https://checkout.paystack.com/abc',
        access_code: 'abc',
        reference: request.reference,
      },
    });
    const result = await new PaystackApi(KEY, send).initialize(request);

    expect(result).toEqual({
      authorizationUrl: 'https://checkout.paystack.com/abc',
      accessCode: 'abc',
      reference: request.reference,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('https://api.paystack.co/transaction/initialize');
    expect(seen[0]!.init.method).toBe('POST');
    expect(new Headers(seen[0]!.init.headers).get('Authorization')).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({
      email: request.email,
      amount: 730000,
      currency: 'NGN',
      reference: request.reference,
      callback_url: request.callbackUrl,
      metadata: { orderCode: 'ES-123456' },
    });
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('throws when Paystack refuses, without the key or the email in the error', async () => {
    const { send } = answering(400, { status: false, message: 'Duplicate Transaction Reference' });
    const error = await new PaystackApi(KEY, send).initialize(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const text = JSON.stringify({ message: (error as Error).message });
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(request.email);
  });

  it('throws on an answer Paystack does not document, or a network failure', async () => {
    for (const body of [{ status: true, data: {} }, { status: true }, 'not json at all']) {
      const { send } = answering(200, body);
      await expect(new PaystackApi(KEY, send).initialize(request)).rejects.toThrow();
    }
    const down: typeof fetch = async () => {
      throw new TypeError('network down');
    };
    await expect(new PaystackApi(KEY, down).initialize(request)).rejects.toThrow();
  });
});

describe('PaystackApi.verify', () => {
  const paid = {
    status: true,
    message: 'Verification successful',
    data: {
      id: 4099260516,
      status: 'success',
      reference: request.reference,
      amount: 730000,
      requested_amount: 730000,
      currency: 'NGN',
      channel: 'card',
      fees: 20950,
      paid_at: '2026-12-08T11:05:00.000Z',
      gateway_response: 'Successful',
      customer: { email: 'someone@esweet.test' },
    },
  };

  it('gets the transaction by reference and keeps only what we check and store', async () => {
    const { seen, send } = answering(200, paid);
    const result = await new PaystackApi(KEY, send).verify(request.reference);

    expect(seen[0]!.url).toBe(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(request.reference)}`,
    );
    expect(seen[0]!.init.method ?? 'GET').toBe('GET');
    expect(result).toEqual({
      reference: request.reference,
      status: 'success',
      amountKobo: 730000,
      requestedAmountKobo: 730000,
      currency: 'NGN',
      channel: 'card',
      feesKobo: 20950,
      paidAt: new Date('2026-12-08T11:05:00.000Z'),
      gatewayResponse: 'Successful',
    });
  });

  it('reads what was asked for apart from the gross when the customer paid the fee', async () => {
    const { send } = answering(200, {
      ...paid,
      data: { ...paid.data, amount: 751250, requested_amount: 730000, fees: 21250 },
    });
    expect(await new PaystackApi(KEY, send).verify(request.reference)).toMatchObject({
      amountKobo: 751250,
      requestedAmountKobo: 730000,
      feesKobo: 21250,
    });
  });

  it('gives requestedAmountKobo null when Paystack leaves requested_amount out', async () => {
    const data: Record<string, unknown> = { ...paid.data };
    delete data.requested_amount;
    const { send } = answering(200, { ...paid, data });
    expect(await new PaystackApi(KEY, send).verify(request.reference)).toMatchObject({
      amountKobo: 730000,
      requestedAmountKobo: null,
    });
  });

  it('reads a transaction not paid yet, with no channel, fees or paid_at', async () => {
    const { send } = answering(200, {
      status: true,
      data: {
        status: 'abandoned',
        reference: request.reference,
        amount: 730000,
        currency: 'NGN',
        channel: null,
        fees: null,
        paid_at: null,
        gateway_response: 'The transaction was not completed',
      },
    });
    expect(await new PaystackApi(KEY, send).verify(request.reference)).toMatchObject({
      status: 'abandoned',
      channel: null,
      feesKobo: null,
      paidAt: null,
    });
  });

  it('answers null for a reference Paystack never saw', async () => {
    // What the test integration answered for an unknown reference (8 Dec 2026).
    const { send } = answering(400, {
      status: false,
      message: 'Transaction reference not found.',
      type: 'validation_error',
      code: 'transaction_not_found',
    });
    expect(await new PaystackApi(KEY, send).verify('ESP-unknown')).toBeNull();
  });

  it('throws on any other failure, so callers leave the payment for later', async () => {
    for (const [status, body] of [
      [500, { status: false, message: 'Server error' }],
      [401, { status: false, message: 'Invalid key' }],
      [200, { status: true, data: { status: 'success' } }],
      [200, { status: true, data: { ...paid.data, amount: '730000' } }],
    ] as const) {
      const { send } = answering(status, body);
      await expect(new PaystackApi(KEY, send).verify(request.reference)).rejects.toThrow();
    }
  });
});
