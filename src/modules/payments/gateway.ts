/**
 * What the payments module needs from Paystack. src/adapters/paystack implements it with the real
 * API; tests pass a fake. Amounts are integer kobo. Never called while a transaction is open.
 */

export type InitializeRequest = {
  email: string;
  amountKobo: number;
  /** Ours, made before the call and already saved: [A-Za-z0-9-] only. */
  reference: string;
  /** Where Paystack sends the customer back; one of our allowed origins. */
  callbackUrl: string;
  /** Shown in the Paystack dashboard only; never trusted when a payment comes back. */
  metadata: { orderCode: string };
};

export type InitializeResult = {
  authorizationUrl: string;
  accessCode: string;
  reference: string;
};

/** Paystack's answer to Verify Transaction, reduced to what we check and store. */
export type VerifiedTransaction = {
  reference: string;
  /** Paystack's status: 'success', 'failed', 'abandoned', 'ongoing', 'pending', 'reversed', … */
  status: string;
  /** What Paystack charged: our amount, plus its fee when the customer pays the fee. */
  amountKobo: number;
  /** What we asked Initialize for (Paystack's requested_amount); null if Paystack left it out. */
  requestedAmountKobo: number | null;
  currency: string;
  channel: string | null;
  feesKobo: number | null;
  paidAt: Date | null;
  gatewayResponse: string | null;
};

export interface PaystackGateway {
  /** Throws when Paystack can't be reached or refuses the request. */
  initialize(request: InitializeRequest): Promise<InitializeResult>;
  /** null when Paystack has no transaction with this reference. Throws when unreachable. */
  verify(reference: string): Promise<VerifiedTransaction | null>;
}
