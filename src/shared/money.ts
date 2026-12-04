// Money in kobo (₦1 = 100 kobo). Every amount is a whole, non-negative number of kobo,
// no larger than MAX_KOBO. All arithmetic stays within safe integers, so it is exact.

/** An amount in kobo. Plain numbers must go through `kobo()` to become one. */
export type Kobo = number & { readonly __brand: 'Kobo' };

/** ₦100,000,000: far above any real order, well inside safe integer range. */
export const MAX_KOBO = 10_000_000_000;

/** 10000 basis points = 100%. */
const FULL_BASIS_POINTS = 10_000;

const isWholeNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Checks a number is a valid amount in kobo. Throws RangeError otherwise. */
export const kobo = (value: number): Kobo => {
  if (!isWholeNumber(value) || value > MAX_KOBO) {
    throw new RangeError(
      `Not a valid amount in kobo: expected a whole number from 0 to ${MAX_KOBO}.`,
    );
  }
  return value as Kobo;
};

/** Whole naira to kobo. Amounts with kobo must be given in kobo, through `kobo()`. */
export const fromNaira = (naira: number): Kobo => {
  if (!isWholeNumber(naira)) {
    throw new RangeError('Not a valid amount in naira: expected a whole number of naira.');
  }
  return kobo(naira * 100);
};

export const add = (a: Kobo, b: Kobo): Kobo => kobo(a + b);

export const sum = (amounts: readonly Kobo[]): Kobo =>
  amounts.reduce<Kobo>((total, amount) => add(total, amount), kobo(0));

/** Throws RangeError if the result would be below zero. */
export const subtract = (a: Kobo, b: Kobo): Kobo => kobo(a - b);

/** Unit price × quantity. The quantity must be a whole number, 0 or more. */
export const times = (unit: Kobo, quantity: number): Kobo => {
  if (!isWholeNumber(quantity)) {
    throw new RangeError('Not a valid quantity: expected a whole number, 0 or more.');
  }
  return kobo(unit * quantity);
};

/**
 * A percentage of an amount, in basis points (10000 = 100%, 1000 = 10%).
 * Rounds down to the whole kobo, so a discount never gives away a fraction.
 */
export const percentOf = (amount: Kobo, basisPoints: number): Kobo => {
  if (!isWholeNumber(basisPoints) || basisPoints > FULL_BASIS_POINTS) {
    throw new RangeError('Not valid basis points: expected a whole number from 0 to 10000.');
  }
  // At most MAX_KOBO × 10000 = 1e14, inside safe integer range, so every step is exact.
  const scaled = amount * basisPoints;
  return kobo((scaled - (scaled % FULL_BASIS_POINTS)) / FULL_BASIS_POINTS);
};

export const min = (a: Kobo, b: Kobo): Kobo => (a <= b ? a : b);

/** For display only, e.g. ₦1,500 or ₦1,500.50. Never parse this back into an amount. */
export const formatNaira = (amount: Kobo): string => {
  const valid = kobo(amount);
  const naira = Math.floor(valid / 100);
  const remainder = valid % 100;
  const grouped = String(naira).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return remainder === 0 ? `₦${grouped}` : `₦${grouped}.${String(remainder).padStart(2, '0')}`;
};
