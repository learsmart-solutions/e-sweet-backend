import { itemsForPricing } from '../catalog';
import { getStore } from '../settings';
import { AppError } from '../../shared/errors';
import { add, kobo, subtract, sum, times, type Kobo } from '../../shared/money';
import { lagosDate, type Clock } from '../../shared/time';
import type { Executor } from '../../shared/tx';
import type { Quote, QuoteInput } from './schemas';

/** A menu item as pricing sees it, read fresh from the menu. */
export type PricingItem = {
  id: string;
  name: string;
  priceKobo: number;
  needsPack: boolean;
  /** Lagos date (YYYY-MM-DD) it was marked sold out, or null. */
  soldOutOn: string | null;
  /** False when the item or its category is archived. */
  listed: boolean;
};

/** The store as pricing sees it (from settings, at the moment of pricing). */
export type PricingStore = {
  open: boolean;
  paused: boolean;
  packUnitFeeKobo: number;
  deliveryFeeKobo: number;
};

const closedMessage = (store: PricingStore) =>
  store.paused
    ? 'We have paused orders for now. Try again a little later.'
    : 'We are closed right now. Check our opening hours.';

/**
 * Prices a bag from the server's own menu and settings. Throws STORE_CLOSED when the store is
 * paused or outside its hours, and ITEM_UNAVAILABLE (field items.<i>.menuItemId) for an item that
 * is unknown, archived, in an archived category, or sold out today in Lagos. VALIDATION_ERROR
 * (field items) when the total would pass MAX_KOBO.
 *
 * Packs: one per portion of an item that needs a pack (two jollof = two packs); drinks, and sides
 * that share the main dish's pack, are set to need none. Discount is 0 until coupons exist.
 */
export const priceCart = (
  input: QuoteInput,
  facts: { items: readonly PricingItem[]; store: PricingStore; today: string },
): Quote => {
  try {
    return priceLines(input, facts);
  } catch (error) {
    // Money refuses any amount above MAX_KOBO (₦100M). A bag that large is the customer's to
    // shrink, not a server fault.
    if (error instanceof RangeError) {
      throw new AppError('VALIDATION_ERROR', {
        field: 'items',
        message: 'This bag is too large for one order. Remove some items to continue.',
      });
    }
    throw error;
  }
};

const priceLines = (
  input: QuoteInput,
  facts: { items: readonly PricingItem[]; store: PricingStore; today: string },
): Quote => {
  const { store, today } = facts;
  if (store.paused || !store.open) {
    throw new AppError('STORE_CLOSED', { message: closedMessage(store) });
  }

  const byId = new Map(facts.items.map((item) => [item.id, item]));
  const lines = input.items.map((line, index) => {
    const item = byId.get(line.menuItemId);
    if (!item || !item.listed || item.soldOutOn === today) {
      throw new AppError('ITEM_UNAVAILABLE', {
        field: `items.${index}.menuItemId`,
        message: item
          ? `${item.name} is not available right now. Remove it to continue.`
          : 'An item in your bag is no longer on the menu. Remove it to continue.',
      });
    }
    const unitPrice = kobo(item.priceKobo);
    return {
      menuItemId: item.id,
      name: item.name,
      unitPriceKobo: unitPrice as number,
      quantity: line.quantity,
      lineTotalKobo: times(unitPrice, line.quantity) as number,
      needsPack: item.needsPack,
    };
  });

  const subtotal: Kobo = sum(lines.map((l) => kobo(l.lineTotalKobo)));
  const packCount = lines.reduce((n, l) => (l.needsPack ? n + l.quantity : n), 0);
  const packUnitFee = kobo(store.packUnitFeeKobo);
  const packFee = times(packUnitFee, packCount);
  const deliveryFee = input.fulfilmentType === 'delivery' ? kobo(store.deliveryFeeKobo) : kobo(0);
  const discount = kobo(0);

  return {
    fulfilmentType: input.fulfilmentType,
    lines,
    subtotalKobo: subtotal,
    packCount,
    packUnitFeeKobo: packUnitFee,
    packFeeKobo: packFee,
    deliveryFeeKobo: deliveryFee,
    discountKobo: discount,
    totalKobo: subtract(add(add(subtotal, packFee), deliveryFee), discount),
  };
};

/** Reads the store settings and the menu items, then prices the bag. */
export const quote = async (db: Executor, clock: Clock, input: QuoteInput): Promise<Quote> => {
  const now = clock.now();
  const store = await getStore(db, { now: () => now });
  const items = await itemsForPricing(
    db,
    input.items.map((line) => line.menuItemId),
  );
  return priceCart(input, { items, store, today: lagosDate(now) });
};
