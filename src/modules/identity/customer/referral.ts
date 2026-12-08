const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const pick = (alphabet: string, byte: number) => alphabet[byte % alphabet.length]!;

/**
 * A new referral code shaped ABC-12X (as in the handoff): about 45 million codes. The bias from
 * byte % 26 is irrelevant here; codes are not secrets, only unique (the database enforces it).
 */
export const newReferralCode = (): string => {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return (
    pick(LETTERS, b[0]!) +
    pick(LETTERS, b[1]!) +
    pick(LETTERS, b[2]!) +
    '-' +
    String(b[3]! % 10) +
    String(b[4]! % 10) +
    pick(LETTERS, b[5]!)
  );
};

const SHAPE = /^[A-Z]{3}-[0-9]{2}[A-Z]$/;

/** Upper-cased and trimmed if it has the right shape, otherwise null. */
export const normaliseReferralCode = (input: string): string | null => {
  const code = input.trim().toUpperCase();
  return SHAPE.test(code) ? code : null;
};
