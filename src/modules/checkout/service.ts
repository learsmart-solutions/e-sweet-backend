import { itemsForPricing } from '../catalog';
import { getStore } from '../settings';
import { AppError } from '../../shared/errors';
import { add, kobo, subtract, sum, times, type Kobo } from '../../shared/money';
import { lagosDate, type Clock } from '../../shared/time';
import type { Executor } from '../../shared/tx';
import type { Quote, QuoteInput } from './schemas';

/** An option as pricing sees it; archived options are never in the list. */
export type PricingOption = {
  id: string;
  name: string;
  priceKobo: number;
  /** Lagos date (YYYY-MM-DD) it was marked sold out, or null. */
  soldOutOn: string | null;
};

/** A group a dish offers, with its rules; archived groups are never in the list. */
export type PricingGroup = {
  id: string;
  label: string;
  min: number;
  /** Null: no limit. */
  max: number | null;
  /** In the menu's order. */
  options: readonly PricingOption[];
};

/** A menu item as pricing sees it, read fresh from the menu. */
export type PricingItem = {
  id: string;
  name: string;
  priceKobo: number;
  /** One portion on another dish's plate; null: the same as priceKobo. */
  extraPortionPriceKobo: number | null;
  needsPack: boolean;
  /** Lagos date (YYYY-MM-DD) it was marked sold out, or null. */
  soldOutOn: string | null;
  /** False when the item or its category is archived. */
  listed: boolean;
  /** In the dish's order; empty when it offers none. */
  optionGroups: readonly PricingGroup[];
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
 * that share the main dish's pack, are set to need none. Plate options go in the dish's pack and
 * add none. Discount is 0 until coupons exist.
 *
 * Plate options: a line's picks must come from its dish's groups and keep each group's min and
 * max (OPTIONS_INVALID, field items.<i>.optionIds); a pick sold out today is ITEM_UNAVAILABLE on
 * the same field. An option picked twice is two portions: both count toward the group's max and
 * both are charged. One plate costs the dish plus its picks.
 *
 * Counter lines only: ownPack counts no pack for the line, and extraPortionIds puts portions of
 * other dishes on the plate, each at that dish's extra portion price and in the same pack. An extra portion
 * needs none of its dish's own picks; one off the menu or sold out today is ITEM_UNAVAILABLE
 * (field items.<i>.extraPortionIds).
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
    const basePrice = kobo(item.priceKobo);
    const options = [
      ...pickedOptions(item, line.optionIds ?? [], index, today),
      ...extraPortions(byId, line.extraPortionIds ?? [], index, today),
    ];
    const unitPrice = add(basePrice, sum(options.map((o) => kobo(o.priceKobo))));
    // An order line must cost something (order_items_price_chk): a ₦0 dish with ₦0 picks is a
    // menu mistake, refused here with a clear error rather than failing when the order is saved.
    if (unitPrice === 0) {
      throw new AppError('ITEM_UNAVAILABLE', {
        field: `items.${index}.menuItemId`,
        message: `${item.name} can't be ordered right now. Remove it to continue.`,
      });
    }
    return {
      menuItemId: item.id,
      name: item.name,
      basePriceKobo: basePrice as number,
      options,
      note: line.note?.trim() || null,
      unitPriceKobo: unitPrice as number,
      quantity: line.quantity,
      lineTotalKobo: times(unitPrice, line.quantity) as number,
      needsPack: item.needsPack && !line.ownPack,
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

const optionsError = (index: number, message: string) =>
  new AppError('OPTIONS_INVALID', { field: `items.${index}.optionIds`, message });

/** Wording for a group's rule, e.g. "Choose 1 Protein" or "Choose up to 3 Sides". */
const groupRule = (group: PricingGroup): string => {
  if (group.max === null) return `Choose at least ${group.min} ${group.label}`;
  if (group.min === group.max) return `Choose ${group.min} ${group.label}`;
  if (group.min === 0) return `Choose up to ${group.max} ${group.label}`;
  return `Choose ${group.min} to ${group.max} ${group.label}`;
};

/**
 * The line's picks, checked against its dish's groups and returned in the menu's order (groups as
 * the dish lists them, then options as the group does), with each pick's label, name and price. A
 * repeated pick is a further portion: it comes back once per portion, next to the first.
 */
const pickedOptions = (
  item: PricingItem,
  optionIds: readonly string[],
  index: number,
  today: string,
): Quote['lines'][number]['options'] => {
  const offered = new Set(item.optionGroups.flatMap((g) => g.options.map((o) => o.id)));
  if (optionIds.some((id) => !offered.has(id))) {
    throw optionsError(index, `One of the choices can't be added to ${item.name}. Pick again.`);
  }
  const portions = new Map<string, number>();
  for (const id of optionIds) portions.set(id, (portions.get(id) ?? 0) + 1);
  const options: Quote['lines'][number]['options'] = [];
  for (const group of item.optionGroups) {
    const inGroup = group.options.flatMap((o) =>
      Array.from({ length: portions.get(o.id) ?? 0 }, () => o),
    );
    const soldOut = inGroup.find((o) => o.soldOutOn === today);
    if (soldOut) {
      throw new AppError('ITEM_UNAVAILABLE', {
        field: `items.${index}.optionIds`,
        message: `${soldOut.name} is sold out today. Choose something else for ${item.name}.`,
      });
    }
    if (inGroup.length < group.min || (group.max !== null && inGroup.length > group.max)) {
      throw optionsError(index, `${groupRule(group)} for ${item.name}.`);
    }
    for (const option of inGroup) {
      options.push({
        id: option.id,
        groupLabel: group.label,
        name: option.name,
        priceKobo: option.priceKobo,
      });
    }
  }
  return options;
};

/** The group label an extra portion is saved under, beside the plate's picks. */
export const EXTRA_PORTION_LABEL = 'Extra portion';

/** Portions of other dishes on this plate, one entry each, priced from the menu. */
const extraPortions = (
  byId: ReadonlyMap<string, PricingItem>,
  ids: readonly string[],
  index: number,
  today: string,
): Quote['lines'][number]['options'] =>
  ids.map((id) => {
    const extra = byId.get(id);
    if (!extra || !extra.listed || extra.soldOutOn === today) {
      throw new AppError('ITEM_UNAVAILABLE', {
        field: `items.${index}.extraPortionIds`,
        message: extra
          ? `${extra.name} is not available right now. Remove the extra portion to continue.`
          : 'An extra portion is no longer on the menu. Remove it to continue.',
      });
    }
    return {
      id: extra.id,
      groupLabel: EXTRA_PORTION_LABEL,
      name: extra.name,
      priceKobo: extra.extraPortionPriceKobo ?? extra.priceKobo,
    };
  });

/** Reads the store settings and the menu items, then prices the bag. */
export const quote = async (db: Executor, clock: Clock, input: QuoteInput): Promise<Quote> => {
  const now = clock.now();
  const store = await getStore(db, { now: () => now });
  const items = await itemsForPricing(
    db,
    input.items.flatMap((line) => [line.menuItemId, ...(line.extraPortionIds ?? [])]),
  );
  return priceCart(input, { items, store, today: lagosDate(now) });
};
