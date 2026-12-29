import { canBePortion, itemsForPricing } from '../catalog';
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
 * Custom plates: a line with portionIds is built from portions, each at its dish's extra portion
 * price, with picks from any of those dishes' groups. No dish is charged at its full price, and the
 * plate takes one pack if any dish on it needs one. A dish that is off the menu, sold out today or
 * not offered by the portion is ITEM_UNAVAILABLE (field items.<i>.portionIds). With portionIds []
 * the plate is only picks (just protein, or sides), from the menuItemId dish's groups: it needs one
 * at least, each group keeps its max but not its min, and that dish may be sold out, as it isn't on
 * the plate.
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
    if (line.portionIds) return customPlate(byId, line, line.portionIds, index, today);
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
      ...pickedOptions(item.name, item.optionGroups, line.optionIds ?? [], index, today),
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
 * The line's picks, checked against the groups its plate offers and returned in the menu's order (groups as
 * the dish lists them, then options as the group does), with each pick's label, name and price. A
 * repeated pick is a further portion: it comes back once per portion, next to the first.
 */
const pickedOptions = (
  plateName: string,
  groups: readonly PricingGroup[],
  optionIds: readonly string[],
  index: number,
  today: string,
): Quote['lines'][number]['options'] => {
  const offered = new Set(groups.flatMap((g) => g.options.map((o) => o.id)));
  if (optionIds.some((id) => !offered.has(id))) {
    throw optionsError(index, `One of the choices can't be added to ${plateName}. Pick again.`);
  }
  const portions = new Map<string, number>();
  for (const id of optionIds) portions.set(id, (portions.get(id) ?? 0) + 1);
  const options: Quote['lines'][number]['options'] = [];
  for (const group of groups) {
    const inGroup = group.options.flatMap((o) =>
      Array.from({ length: portions.get(o.id) ?? 0 }, () => o),
    );
    const soldOut = inGroup.find((o) => o.soldOutOn === today);
    if (soldOut) {
      throw new AppError('ITEM_UNAVAILABLE', {
        field: `items.${index}.optionIds`,
        message: `${soldOut.name} is sold out today. Choose something else for ${plateName}.`,
      });
    }
    if (inGroup.length < group.min || (group.max !== null && inGroup.length > group.max)) {
      throw optionsError(index, `${groupRule(group)} for ${plateName}.`);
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

/** The name a custom plate is ordered under, and the group label its portions are saved under. */
export const CUSTOM_PLATE_NAME = 'Custom plate';
export const PORTION_LABEL = 'Portion';

/**
 * A plate built from portions, or with none, from picks alone: see priceCart. Repeated portions
 * come back next to each other.
 */
const customPlate = (
  byId: ReadonlyMap<string, PricingItem>,
  line: QuoteInput['items'][number],
  portionIds: readonly string[],
  index: number,
  today: string,
): Quote['lines'][number] => {
  const field = `items.${index}.portionIds`;
  if (!portionIds.length) return picksOnlyPlate(byId, line, index, today);
  if (!portionIds.includes(line.menuItemId)) {
    throw new AppError('VALIDATION_ERROR', {
      field,
      message: 'menuItemId must be one of the portions on the plate.',
    });
  }
  const dishes = [...new Set(portionIds)].map((id) => {
    const dish = byId.get(id);
    const priceKobo = dish?.extraPortionPriceKobo ?? null;
    if (!dish || !dish.listed || dish.soldOutOn === today || !canBePortion(priceKobo)) {
      throw new AppError('ITEM_UNAVAILABLE', {
        field,
        message: dish
          ? `${dish.name} is not available by the portion right now. Take it off the plate to continue.`
          : 'A dish on your plate is no longer on the menu. Take it off to continue.',
      });
    }
    return { dish, priceKobo };
  });
  const portions = dishes.flatMap(({ dish, priceKobo }) =>
    portionIds
      .filter((id) => id === dish.id)
      .map(() => ({ id: dish.id, groupLabel: PORTION_LABEL, name: dish.name, priceKobo })),
  );
  // Dishes share groups (one Protein group on every rice dish), so each counts once. The
  // menuItemId dish's groups come first, in its order.
  const main = dishes.filter(({ dish }) => dish.id === line.menuItemId);
  const groups = [
    ...new Map(
      [...main, ...dishes].flatMap(({ dish }) => dish.optionGroups).map((g) => [g.id, g]),
    ).values(),
  ];
  const options = [
    ...portions,
    ...pickedOptions('your plate', groups, line.optionIds ?? [], index, today),
    ...extraPortions(byId, line.extraPortionIds ?? [], index, today),
  ];
  const unitPrice = sum(options.map((o) => kobo(o.priceKobo)));
  return {
    menuItemId: line.menuItemId,
    name: CUSTOM_PLATE_NAME,
    basePriceKobo: 0,
    options,
    note: line.note?.trim() || null,
    unitPriceKobo: unitPrice as number,
    quantity: line.quantity,
    lineTotalKobo: times(unitPrice, line.quantity) as number,
    needsPack: dishes.some(({ dish }) => dish.needsPack) && !line.ownPack,
  };
};

/** A custom plate with no dish on it. The menuItemId dish only says what can be picked. */
const picksOnlyPlate = (
  byId: ReadonlyMap<string, PricingItem>,
  line: QuoteInput['items'][number],
  index: number,
  today: string,
): Quote['lines'][number] => {
  const dish = byId.get(line.menuItemId);
  if (!dish || !dish.listed || !canBePortion(dish.extraPortionPriceKobo)) {
    throw new AppError('ITEM_UNAVAILABLE', {
      field: `items.${index}.portionIds`,
      message: 'This plate can no longer be ordered. Remove it and build it again.',
    });
  }
  // A required protein goes with a dish; sides alone are fine without one.
  const groups = dish.optionGroups.map((group) => ({ ...group, min: 0 }));
  const options = [
    ...pickedOptions('your plate', groups, line.optionIds ?? [], index, today),
    ...extraPortions(byId, line.extraPortionIds ?? [], index, today),
  ];
  const unitPrice = sum(options.map((o) => kobo(o.priceKobo)));
  // Nothing picked, or only ₦0 picks: an order line must cost something (order_items_price_chk).
  if (unitPrice === 0) {
    throw optionsError(index, 'Choose at least one protein or side for your plate.');
  }
  return {
    menuItemId: dish.id,
    name: CUSTOM_PLATE_NAME,
    basePriceKobo: 0,
    options,
    note: line.note?.trim() || null,
    unitPriceKobo: unitPrice as number,
    quantity: line.quantity,
    lineTotalKobo: times(unitPrice, line.quantity) as number,
    needsPack: dish.needsPack && !line.ownPack,
  };
};

/** Reads the store settings and the menu items, then prices the bag. */
export const quote = async (db: Executor, clock: Clock, input: QuoteInput): Promise<Quote> => {
  const now = clock.now();
  const store = await getStore(db, { now: () => now });
  const items = await itemsForPricing(
    db,
    input.items.flatMap((line) => [
      line.menuItemId,
      ...(line.portionIds ?? []),
      ...(line.extraPortionIds ?? []),
    ]),
  );
  return priceCart(input, { items, store, today: lagosDate(now) });
};
