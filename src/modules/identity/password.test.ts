import { describe, expect, it, vi } from 'vitest';
import { ARGON2ID_PARAMS, hashPassword, verifyPassword } from './password';

// Real Argon2id at full strength: each hash takes about a third of a second, more on a busy CI
// runner while other test files share the CPU.
vi.setConfig({ testTimeout: 30_000 });

describe('password hashing', () => {
  it('writes an Argon2id PHC string with the agreed parameters', async () => {
    const hash = await hashPassword('Kitchen#2026');

    expect(ARGON2ID_PARAMS).toEqual({ m: 7_168, t: 5, p: 1 });
    expect(hash).toMatch(
      /^\$argon2id\$v=19\$m=7168,t=5,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
    );
    expect(hash).not.toContain('Kitchen#2026');
  });

  it('verifies the right password and refuses a wrong one', async () => {
    const hash = await hashPassword('Kitchen#2026');

    expect(await verifyPassword(hash, 'Kitchen#2026')).toBe(true);
    expect(await verifyPassword(hash, 'kitchen#2026')).toBe(false);
    expect(await verifyPassword(hash, 'Kitchen#2026 ')).toBe(false);
  });

  it('salts every hash, so the same password never gives the same string', async () => {
    const [first, second] = [
      await hashPassword('Kitchen#2026'),
      await hashPassword('Kitchen#2026'),
    ];

    expect(first).not.toBe(second);
  });

  it('returns false, never throws, for a hash it did not write', async () => {
    const real = await hashPassword('Kitchen#2026');
    const tampered = real.slice(0, -2) + (real.endsWith('AA') ? 'BB' : 'AA');

    for (const hash of [
      tampered,
      '',
      'not a hash',
      '$argon2i$v=19$m=7168,t=5,p=1$c2FsdHNhbHRzYWx0c2FsdA$aGFzaA',
      // Parameters an attacker could plant to burn CPU or memory are refused before hashing.
      real.replace('m=7168', 'm=4194304'),
      real.replace('t=5', 't=99'),
      // A scrypt hash in Better Auth's default format.
      'a1b2c3d4e5f60718293a4b5c6d7e8f90:' + 'ab'.repeat(64),
    ]) {
      await expect(verifyPassword(hash, 'Kitchen#2026')).resolves.toBe(false);
    }
  });
});

describe('password normalisation', () => {
  it('treats a composed and a decomposed accent as the same password (NFKC)', async () => {
    const composed = 'Café#2026A';
    const decomposed = 'Café#2026A';
    const hash = await hashPassword(composed);

    expect(composed).not.toBe(decomposed);
    expect(await verifyPassword(hash, decomposed)).toBe(true);
  });
});
