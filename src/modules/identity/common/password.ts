import { argon2idAsync } from '@noble/hashes/argon2.js';

/**
 * Password hashing for staff (and customers later): Argon2id, stored as a PHC string such as
 * $argon2id$v=19$m=7168,t=5,p=1$<salt>$<hash>, so the parameters can be raised later and old
 * hashes still verify.
 */

/**
 * One of OWASP's equal-strength Argon2id settings: 7 MiB, 5 passes, 1 lane. The lowest-memory
 * one, because every sign-in running at the same moment shares one 128 MB Worker isolate.
 */
export const ARGON2ID_PARAMS = { m: 7_168, t: 5, p: 1 } as const;

const SALT_BYTES = 16;
const HASH_BYTES = 32;

// What verify accepts from a stored hash. A hash we didn't write (or one planted in the database)
// can't make us burn CPU or memory: anything outside these bounds is refused before hashing.
const MAX_M = 65_536;
const MAX_T = 10;
const PHC =
  /^\$argon2id\$v=19\$m=(\d{1,6}),t=(\d{1,2}),p=1\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/;

// NFKC, so the same password typed on two devices (composed vs decomposed accents) matches.
const encode = (password: string) => new TextEncoder().encode(password.normalize('NFKC'));

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=+$/, '');
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const derive = (password: string, salt: Uint8Array, m: number, t: number) =>
  argon2idAsync(encode(password), salt, { m, t, p: 1, dkLen: HASH_BYTES });

export const hashPassword = async (password: string): Promise<string> => {
  const { m, t, p } = ARGON2ID_PARAMS;
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await derive(password, salt, m, t);
  return `$argon2id$v=19$m=${m},t=${t},p=${p}$${toBase64(salt)}$${toBase64(hash)}`;
};

/** Compares in time that depends only on the length, never on where the bytes differ. */
const sameBytes = (a: Uint8Array, b: Uint8Array) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
};

/** False for a wrong password and for anything that isn't a hash we wrote; never throws. */
export const verifyPassword = async (hash: string, password: string): Promise<boolean> => {
  const match = PHC.exec(hash);
  if (!match) return false;
  const m = Number(match[1]);
  const t = Number(match[2]);
  if (m < 8 || m > MAX_M || t < 1 || t > MAX_T) return false;
  try {
    const expected = fromBase64(match[4]!);
    const actual = await derive(password, fromBase64(match[3]!), m, t);
    return sameBytes(actual, expected);
  } catch {
    return false;
  }
};
