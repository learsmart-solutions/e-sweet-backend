import { describe, expect, it } from 'vitest';
import { hashToken, keyedHash, newInviteToken } from './tokens';

describe('token hashing', () => {
  it('hashes the known SHA-256 test vector', async () => {
    expect(await hashToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('keyedHash is HMAC-SHA-256 (RFC 4231 test case 2)', async () => {
    expect(await keyedHash('Jefe', 'what do ya want for nothing?')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });

  it('keyedHash depends on the secret, so a counter key cannot be guessed from the email', async () => {
    const [a, b] = [await keyedHash('secret-one', 'x@y.z'), await keyedHash('secret-two', 'x@y.z')];

    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it('newInviteToken gives a 43-character base64url token and its SHA-256, different every time', async () => {
    const a = await newInviteToken();
    const b = await newInviteToken();

    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.tokenHash).toBe(await hashToken(a.token));
    expect(a.token).not.toBe(b.token);
  });
});
