import { createHmac } from 'node:crypto';
import type {
  InitializeRequest,
  InitializeResult,
  PaystackGateway,
  VerifiedTransaction,
} from '../../src/modules/payments';
import { PAYSTACK_TEST_SECRET } from './customer-app';

/**
 * Stands in for Paystack's API. Initialize hands out a checkout URL per reference; Verify answers
 * whatever the test set with `pay` or `answer` (and null for a reference it never saw).
 */
export class FakePaystack implements PaystackGateway {
  initialized: InitializeRequest[] = [];
  verified: string[] = [];
  /** Makes the next Initialize throw, as when Paystack is unreachable. */
  failNextInitialize = false;
  /** While true, Verify throws, as when Paystack is unreachable. */
  verifyDown = false;
  /** Runs inside Initialize before it answers: e.g. deliver the webhook first. */
  beforeInitializeAnswers?: (request: InitializeRequest) => Promise<void>;
  /** Runs inside Verify before it answers, once: e.g. let the customer start a checkout first. */
  beforeVerifyAnswers?: (reference: string) => Promise<void>;
  private answers = new Map<string, VerifiedTransaction>();

  async initialize(request: InitializeRequest): Promise<InitializeResult> {
    if (this.failNextInitialize) {
      this.failNextInitialize = false;
      throw new Error('paystack unavailable (test)');
    }
    this.initialized.push(request);
    // Until the test says otherwise, Verify reports the checkout as not paid yet.
    if (!this.answers.has(request.reference)) {
      this.answers.set(request.reference, this.transaction(request.reference, request.amountKobo));
    }
    await this.beforeInitializeAnswers?.(request);
    return {
      authorizationUrl: `https://checkout.paystack.test/${request.reference}`,
      accessCode: `access-${request.reference}`,
      reference: request.reference,
    };
  }

  async verify(reference: string): Promise<VerifiedTransaction | null> {
    this.verified.push(reference);
    if (this.verifyDown) throw new Error('paystack unavailable (test)');
    const hook = this.beforeVerifyAnswers;
    this.beforeVerifyAnswers = undefined;
    await hook?.(reference);
    return this.answers.get(reference) ?? null;
  }

  /** Verify reports this reference as paid (by default the amount that was initialized). */
  pay(reference: string, overrides: Partial<VerifiedTransaction> = {}): VerifiedTransaction {
    // What was asked for: the initialized amount, or for a reference this fake never initialized
    // (an attempt left by a crash), the amount the test gives.
    const amount =
      this.initialized.find((r) => r.reference === reference)?.amountKobo ??
      overrides.amountKobo ??
      0;
    const paid = {
      ...this.transaction(reference, amount),
      status: 'success',
      channel: 'card',
      feesKobo: 1500,
      paidAt: new Date(),
      gatewayResponse: 'Successful',
      ...overrides,
    };
    this.answers.set(reference, paid);
    return paid;
  }

  /** Verify reports this reference with the given status (e.g. 'abandoned', 'failed'). */
  answer(reference: string, status: string): void {
    const amount = this.initialized.find((r) => r.reference === reference)?.amountKobo ?? 0;
    this.answers.set(reference, { ...this.transaction(reference, amount), status });
  }

  private transaction(reference: string, amountKobo: number): VerifiedTransaction {
    return {
      reference,
      status: 'ongoing',
      amountKobo,
      requestedAmountKobo: amountKobo,
      currency: 'NGN',
      channel: null,
      feesKobo: null,
      paidAt: null,
      gatewayResponse: null,
    };
  }
}

/** A charge.success webhook body as Paystack sends it (trimmed), as the exact string to sign. */
export const chargeSuccessBody = (
  reference: string,
  amountKobo: number,
  extra: { currency?: string; event?: string } = {},
): string =>
  JSON.stringify({
    event: extra.event ?? 'charge.success',
    data: {
      id: 4099260516,
      domain: 'test',
      status: 'success',
      reference,
      amount: amountKobo,
      currency: extra.currency ?? 'NGN',
      channel: 'card',
      paid_at: '2026-12-07T11:05:00.000Z',
      customer: { email: 'someone@esweet.test', customer_code: 'CUS_test' },
      metadata: { orderCode: 'ES-000000' },
    },
  });

/** x-paystack-signature for these exact bytes: hex HMAC-SHA512 keyed with the secret key. */
export const signWebhook = (rawBody: string, secret = PAYSTACK_TEST_SECRET): string =>
  createHmac('sha512', secret).update(rawBody).digest('hex');
