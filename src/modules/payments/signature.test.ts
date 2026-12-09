import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyPaystackSignature } from './signature';

// A throwaway key for these tests; not a Paystack key.
const SECRET = 'sk_test_unit_only_0123456789abcdef';
const encoder = new TextEncoder();

// Computed with Node's crypto, independently of the code under test.
const sign = (body: string, secret = SECRET) =>
  createHmac('sha512', secret).update(body).digest('hex');

const body = '{"event":"charge.success","data":{"reference":"ESP-abc","amount":730000}}';

describe('verifyPaystackSignature', () => {
  it('accepts the HMAC-SHA512 of the raw body, in lower- or upper-case hex', async () => {
    expect(await verifyPaystackSignature(encoder.encode(body), sign(body), SECRET)).toBe(true);
    expect(
      await verifyPaystackSignature(encoder.encode(body), sign(body).toUpperCase(), SECRET),
    ).toBe(true);
  });

  it('refuses a body changed after signing, even only its whitespace', async () => {
    const signature = sign(body);
    const reformatted = JSON.stringify(JSON.parse(body), null, 1);
    expect(await verifyPaystackSignature(encoder.encode(reformatted), signature, SECRET)).toBe(
      false,
    );
    const tampered = body.replace('730000', '1');
    expect(await verifyPaystackSignature(encoder.encode(tampered), signature, SECRET)).toBe(false);
  });

  it('refuses a missing, foreign or malformed signature without throwing', async () => {
    const good = sign(body);
    for (const signature of [
      undefined,
      null,
      '',
      sign(body, 'sk_test_some_other_key_0000000000'), // another key
      good.slice(0, -2), // too short
      `${good}00`, // too long
      `${good.slice(0, -1)}g`, // not hex
      sign(body).slice(0, 64), // a SHA-256-length value
      `sha512=${good}`,
      ` ${good}`,
    ]) {
      expect(await verifyPaystackSignature(encoder.encode(body), signature, SECRET)).toBe(false);
    }
  });

  it('refuses everything when the key is empty', async () => {
    expect(await verifyPaystackSignature(encoder.encode(body), sign(body, ''), '')).toBe(false);
  });
});
