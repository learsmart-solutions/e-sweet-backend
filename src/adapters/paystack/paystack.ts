import type {
  InitializeRequest,
  InitializeResult,
  PaystackGateway,
  VerifiedTransaction,
} from '../../modules/payments';

const BASE_URL = 'https://api.paystack.co';
// Short enough that a pay request finishes well inside the 60 s after which an attempt with no
// checkout counts as crashed (src/modules/payments/service.ts).
const TIMEOUT_MS = 10_000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;
const isInt = (value: unknown): value is number => Number.isSafeInteger(value);
const optionalString = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

/**
 * Paystack's Transaction API (Initialize and Verify) over fetch, keyed with the secret key.
 * Errors name the endpoint and HTTP status only: never the key, the email or the body.
 */
export class PaystackApi implements PaystackGateway {
  constructor(
    private readonly secretKey: string,
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async initialize(request: InitializeRequest): Promise<InitializeResult> {
    const { status, body } = await this.call('POST', '/transaction/initialize', {
      email: request.email,
      amount: request.amountKobo,
      currency: 'NGN',
      reference: request.reference,
      callback_url: request.callbackUrl,
      metadata: request.metadata,
    });
    const data = isObject(body) && body.status === true ? body.data : undefined;
    if (
      status !== 200 ||
      !isObject(data) ||
      typeof data.authorization_url !== 'string' ||
      typeof data.access_code !== 'string' ||
      data.reference !== request.reference
    ) {
      throw new Error(`Paystack initialize answered ${status} without a checkout`);
    }
    return {
      authorizationUrl: data.authorization_url,
      accessCode: data.access_code,
      reference: data.reference,
    };
  }

  async verify(reference: string): Promise<VerifiedTransaction | null> {
    const { status, body } = await this.call(
      'GET',
      `/transaction/verify/${encodeURIComponent(reference)}`,
    );
    if (isObject(body) && body.status === false && body.code === 'transaction_not_found') {
      return null;
    }
    const data = isObject(body) && body.status === true ? body.data : undefined;
    if (
      status !== 200 ||
      !isObject(data) ||
      typeof data.status !== 'string' ||
      typeof data.reference !== 'string' ||
      !isInt(data.amount) ||
      typeof data.currency !== 'string'
    ) {
      throw new Error(`Paystack verify answered ${status} without a transaction`);
    }
    const paidAt = typeof data.paid_at === 'string' ? new Date(data.paid_at) : null;
    return {
      reference: data.reference,
      status: data.status,
      amountKobo: data.amount,
      requestedAmountKobo: isInt(data.requested_amount) ? data.requested_amount : null,
      currency: data.currency,
      channel: optionalString(data.channel),
      feesKobo: isInt(data.fees) ? data.fees : null,
      paidAt: paidAt && !Number.isNaN(paidAt.getTime()) ? paidAt : null,
      gatewayResponse: optionalString(data.gateway_response),
    };
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const res = await this.send(`${BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      parsed = undefined;
    }
    return { status: res.status, body: parsed };
  }
}
