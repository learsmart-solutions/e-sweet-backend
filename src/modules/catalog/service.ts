import type { z } from '@hono/zod-openapi';
import * as audit from '../audit';
import type { AuditActor, AuditEntry } from '../audit';
import { AppError } from '../../shared/errors';
import { kobo } from '../../shared/money';
import { lagosDate, systemClock, type Clock } from '../../shared/time';
import { withTx, type ConstraintErrors, type Executor, type Tx } from '../../shared/tx';
import {
  CategoryPatchBody,
  MenuItemOptionGroupsBody,
  MenuItemPatchBody,
  MenuOptionPatchBody,
  NewCategoryBody,
  NewMenuItemBody,
  NewMenuOptionBody,
  NewOptionGroupBody,
  OptionGroupPatchBody,
  slugify,
  type AdminCategory,
  type AdminMenu,
  type AdminMenuItem,
  type AdminMenuOption,
  type AdminOptionGroup,
  type AdminOptionGroups,
  type MenuItemOptionGroups,
  type MenuItemOptionGroupsResult,
  type MenuOptionPatch,
  type NewMenuOption,
  type NewOptionGroup,
  type OptionGroupPatch,
  type CategoryPatch,
  type Menu,
  type MenuItemPatch,
  type NewMenuItem,
} from './schemas';
import {
  insertCategory,
  insertMenuItem,
  countLiveOptions,
  groupIsOnADish,
  findMenuOptionBySlug,
  findOptionGroupBySlug,
  insertMenuOption,
  insertOptionGroup,
  liveOptionNamed,
  listItemGroupIds,
  listOptionGroupsForAdmin,
  lockMenuOption,
  lockOptionGroup,
  replaceItemGroups,
  shareLockOptionGroups,
  updateMenuOptionRow,
  updateOptionGroupRow,
  type MenuOptionChanges,
  type MenuOptionRow,
  type OptionGroupChanges,
  type OptionGroupRow,
  listActiveMenuRows,
  listActiveOptionRows,
  listAllForAdmin,
  listPricingRows,
  lockCategory,
  lockMenuItem,
  updateCategory as updateCategoryRow,
  updateMenuItemRow,
  upsertCategories,
  upsertItems,
  type CategoryRow,
  type CategorySeed,
  type ItemSeed,
  type MenuItemChanges,
  type MenuItemRow,
  type MenuRow,
  type OptionRow,
  type PricingRow,
} from './repo';

type OptionGroup = Menu['categories'][number]['items'][number]['optionGroups'][number];

/** Each dish's option groups from rows already in display order; sold out means today in Lagos. */
const groupOptions = (rows: readonly OptionRow[], today: string): Map<string, OptionGroup[]> => {
  const byItem = new Map<string, OptionGroup[]>();
  for (const row of rows) {
    let groups = byItem.get(row.menuItemId);
    if (!groups) byItem.set(row.menuItemId, (groups = []));
    let group = groups.at(-1);
    if (group?.id !== row.groupId) {
      group = {
        id: row.groupId,
        slug: row.groupSlug,
        label: row.groupLabel,
        min: row.minPicks,
        max: row.maxPicks,
        options: [],
      };
      groups.push(group);
    }
    if (row.optionId !== null) {
      group.options.push({
        id: row.optionId,
        name: row.optionName!,
        priceKobo: row.priceKobo!,
        available: row.soldOutOn !== today,
      });
    }
  }
  return byItem;
};

/**
 * Whether a group with this many options to choose from can be filled. A pick can repeat (2×
 * Chicken), and max is never below min, so one option is enough for any min: only a required
 * group with none can't be.
 */
const canBeFilled = (min: number, options: number): boolean => min === 0 || options > 0;

/**
 * Whether a dish can be a portion on a custom plate: once admins have set what one portion costs.
 * Without a price (or at ₦0) it is sold only as its own plate.
 */
export const canBePortion = (
  extraPortionPriceKobo: number | null,
): extraPortionPriceKobo is number => extraPortionPriceKobo !== null && extraPortionPriceKobo > 0;

/** A required group with no option left today (the last protein ran out). */
const cannotBeFilled = (group: OptionGroup): boolean =>
  !canBeFilled(group.min, group.options.filter((option) => option.available).length);

/**
 * Groups rows (already in display order) into categories. An item is sold out today when its date
 * is today in Lagos (yesterday's date means it is available again), or when one of its required
 * option groups can't be filled today (the last protein ran out), so customers can't add a dish
 * checkout would refuse. Categories with no active items are left out. Each item carries its
 * option groups (empty when it has none).
 */
export const buildMenu = (
  rows: readonly MenuRow[],
  today: string,
  optionRows: readonly OptionRow[] = [],
): Menu => {
  const options = groupOptions(optionRows, today);
  const categories: Menu['categories'] = [];
  for (const row of rows) {
    let category = categories.at(-1);
    if (category?.id !== row.categoryId) {
      category = { id: row.categoryId, slug: row.categorySlug, name: row.categoryName, items: [] };
      categories.push(category);
    }
    const optionGroups = options.get(row.itemId) ?? [];
    category.items.push({
      id: row.itemId,
      slug: row.itemSlug,
      name: row.name,
      description: row.description,
      priceKobo: row.priceKobo,
      extraPortionPriceKobo: row.extraPortionPriceKobo,
      customPlate: canBePortion(row.extraPortionPriceKobo),
      badge: row.badge,
      category: row.categoryName,
      image: row.imageUrl,
      needsPack: row.needsPack,
      soldOutToday: row.soldOutOn === today || optionGroups.some(cannotBeFilled),
      optionGroups,
    });
  }
  return { categories };
};

export const getMenu = async (db: Executor, clock: Clock): Promise<Menu> => {
  const [rows, optionRows] = [await listActiveMenuRows(db), await listActiveOptionRows(db)];
  return buildMenu(rows, lagosDate(clock.now()), optionRows);
};

/** A dish's option group as checkout prices it: every live option, with its sold-out date. */
export type PricingOptionGroup = {
  id: string;
  label: string;
  min: number;
  max: number | null;
  options: { id: string; name: string; priceKobo: number; soldOutOn: string | null }[];
};

/**
 * Menu items by id, with what checkout needs to price them, their option groups included (same
 * rules as the menu: archived groups and options left out). Unknown ids are left out.
 */
export const itemsForPricing = async (
  db: Executor,
  ids: readonly string[],
): Promise<(PricingRow & { optionGroups: PricingOptionGroup[] })[]> => {
  const rows = await listPricingRows(db, ids);
  const byItem = new Map<string, PricingOptionGroup[]>();
  for (const row of await listActiveOptionRows(db, ids)) {
    let groups = byItem.get(row.menuItemId);
    if (!groups) byItem.set(row.menuItemId, (groups = []));
    let group = groups.at(-1);
    if (group?.id !== row.groupId) {
      group = {
        id: row.groupId,
        label: row.groupLabel,
        min: row.minPicks,
        max: row.maxPicks,
        options: [],
      };
      groups.push(group);
    }
    if (row.optionId !== null) {
      group.options.push({
        id: row.optionId,
        name: row.optionName!,
        priceKobo: row.priceKobo!,
        soldOutOn: row.soldOutOn,
      });
    }
  }
  return rows.map((row) => ({ ...row, optionGroups: byItem.get(row.id) ?? [] }));
};

/** Loads sample or launch menu data. Safe to run twice (upserts on slug). Used by db/seed only. */
export const seedCatalog = async (
  db: Executor,
  data: { categories: readonly CategorySeed[]; items: readonly ItemSeed[] },
): Promise<void> => {
  await upsertCategories(db, data.categories);
  await upsertItems(db, data.items);
};

// ---- Admin ----
// Each write: one transaction that locks the row, applies the change and records the audit row,
// so the change and its audit row commit or roll back together.

export type AdminOptions = { clock?: Clock; requestId?: string };

/**
 * A taken slug. When the admin gave no slug, it was made from the name, so the error blames the
 * name and says what to do.
 */
const slugTaken = (slugGiven: boolean): ConstraintErrors => {
  const error = slugGiven
    ? { code: 'CONFLICT' as const, field: 'slug', message: 'That slug is already used.' }
    : {
        code: 'CONFLICT' as const,
        field: 'name',
        message: 'Something with a similar name exists. Use a different name, or set a slug.',
      };
  return { categories_slug_key: error, menu_items_slug_key: error };
};

const toAdminCategory = (row: CategoryRow): AdminCategory => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  sortOrder: row.sortOrder,
  archived: row.archivedAt !== null,
});

const toAdminItem = (row: MenuItemRow, today: string): AdminMenuItem => ({
  id: row.id,
  slug: row.slug,
  categoryId: row.categoryId,
  name: row.name,
  description: row.description,
  priceKobo: row.priceKobo,
  extraPortionPriceKobo: row.extraPortionPriceKobo,
  customPlate: canBePortion(row.extraPortionPriceKobo),
  badge: row.badge,
  image: row.imageUrl,
  sortOrder: row.sortOrder,
  needsPack: row.needsPack,
  soldOutToday: row.soldOutOn === today,
  archived: row.archivedAt !== null,
});

// Audit snapshots. The audit module hides any key containing "name" (meant for people); a menu
// name is not personal, so every catalog record keeps it (MENU_AUDIT_KEEP).
const MENU_AUDIT_KEEP = ['name'] as const;
const recordMenuChange = (tx: Tx, entry: AuditEntry) =>
  audit.record(tx, { ...entry, keep: MENU_AUDIT_KEEP });

const categoryAudit = (row: CategoryRow) => ({
  slug: row.slug,
  name: row.name,
  sortOrder: row.sortOrder,
  archived: row.archivedAt !== null,
});
const itemAudit = (row: MenuItemRow) => ({
  slug: row.slug,
  categoryId: row.categoryId,
  name: row.name,
  description: row.description,
  priceKobo: row.priceKobo,
  extraPortionPriceKobo: row.extraPortionPriceKobo,
  badge: row.badge,
  image: row.imageUrl,
  sortOrder: row.sortOrder,
  needsPack: row.needsPack,
  soldOutOn: row.soldOutOn,
  archived: row.archivedAt !== null,
});

const todayIn = (options: AdminOptions) => lagosDate((options.clock ?? systemClock).now());

const lockCategoryOr404 = async (tx: Tx, id: string): Promise<CategoryRow> => {
  const row = await lockCategory(tx, id);
  if (!row) throw new AppError('NOT_FOUND');
  return row;
};
const lockItemOr404 = async (tx: Tx, id: string): Promise<MenuItemRow> => {
  const row = await lockMenuItem(tx, id);
  if (!row) throw new AppError('NOT_FOUND');
  return row;
};
/** An item may only be placed in a category that exists and is not archived. */
const usableCategory = async (tx: Tx, categoryId: string): Promise<void> => {
  const category = await lockCategory(tx, categoryId);
  if (!category) throw new AppError('NOT_FOUND', { field: 'categoryId' });
  if (category.archivedAt !== null) {
    throw new AppError('CONFLICT', {
      field: 'categoryId',
      message: 'That category is archived. Restore it first.',
    });
  }
};

export const listMenuForAdmin = async (
  db: Executor,
  options: AdminOptions = {},
): Promise<AdminMenu> => {
  const today = todayIn(options);
  const { categories, items } = await listAllForAdmin(db);
  return {
    categories: categories.map(toAdminCategory),
    items: items.map((row) => toAdminItem(row, today)),
  };
};

export const createCategory = (
  db: Executor,
  actor: AuditActor,
  input: z.input<typeof NewCategoryBody>,
  options: AdminOptions = {},
): Promise<AdminCategory> => {
  const body = NewCategoryBody.parse(input);
  return withTx(
    db,
    async (tx) => {
      const row = await insertCategory(tx, {
        slug: body.slug ?? slugify(body.name),
        name: body.name,
        sortOrder: body.sortOrder,
      });
      await recordMenuChange(tx, {
        actor,
        action: 'category.created',
        entity: { type: 'category', id: row.id },
        after: categoryAudit(row),
        requestId: options.requestId,
      });
      return toAdminCategory(row);
    },
    { constraints: slugTaken(body.slug !== undefined) },
  );
};

export const updateCategory = (
  db: Executor,
  actor: AuditActor,
  id: string,
  input: CategoryPatch,
  options: AdminOptions = {},
): Promise<AdminCategory> => {
  const patch = CategoryPatchBody.parse(input);
  return withTx(db, async (tx) => {
    const before = await lockCategoryOr404(tx, id);
    const row = await updateCategoryRow(tx, id, patch);
    await recordMenuChange(tx, {
      actor,
      action: 'category.updated',
      entity: { type: 'category', id },
      before: categoryAudit(before),
      after: categoryAudit(row),
      requestId: options.requestId,
    });
    return toAdminCategory(row);
  });
};

/** Archive or restore. Asking for the state it is already in changes nothing and records nothing. */
export const setCategoryArchived = (
  db: Executor,
  actor: AuditActor,
  id: string,
  archived: boolean,
  options: AdminOptions = {},
): Promise<AdminCategory> =>
  withTx(db, async (tx) => {
    const before = await lockCategoryOr404(tx, id);
    if ((before.archivedAt !== null) === archived) return toAdminCategory(before);
    const row = await updateCategoryRow(tx, id, {
      archivedAt: archived ? (options.clock ?? systemClock).now() : null,
    });
    await recordMenuChange(tx, {
      actor,
      action: archived ? 'category.archived' : 'category.restored',
      entity: { type: 'category', id },
      before: categoryAudit(before),
      after: categoryAudit(row),
      requestId: options.requestId,
    });
    return toAdminCategory(row);
  });

export const createMenuItem = (
  db: Executor,
  actor: AuditActor,
  input: NewMenuItem,
  options: AdminOptions = {},
): Promise<AdminMenuItem> => {
  const body = NewMenuItemBody.parse(input);
  return withTx(
    db,
    async (tx) => {
      await usableCategory(tx, body.categoryId);
      const row = await insertMenuItem(tx, {
        slug: body.slug ?? slugify(body.name),
        categoryId: body.categoryId,
        name: body.name,
        description: body.description,
        priceKobo: kobo(body.priceKobo),
        extraPortionPriceKobo: body.extraPortionPriceKobo,
        badge: body.badge,
        imageUrl: body.image,
        sortOrder: body.sortOrder,
        needsPack: body.needsPack,
      });
      await recordMenuChange(tx, {
        actor,
        action: 'menu_item.created',
        entity: { type: 'menu_item', id: row.id },
        after: itemAudit(row),
        requestId: options.requestId,
      });
      return toAdminItem(row, todayIn(options));
    },
    { constraints: slugTaken(body.slug !== undefined) },
  );
};

export const updateMenuItem = (
  db: Executor,
  actor: AuditActor,
  id: string,
  input: MenuItemPatch,
  options: AdminOptions = {},
): Promise<AdminMenuItem> => {
  const { image, priceKobo, ...rest } = MenuItemPatchBody.parse(input);
  const changes: MenuItemChanges = {
    ...rest,
    ...(image === undefined ? {} : { imageUrl: image }),
    ...(priceKobo === undefined ? {} : { priceKobo: kobo(priceKobo) }),
  };
  return withTx(db, async (tx) => {
    const before = await lockItemOr404(tx, id);
    if (changes.categoryId !== undefined && changes.categoryId !== before.categoryId) {
      await usableCategory(tx, changes.categoryId);
    }
    const row = await updateMenuItemRow(tx, id, changes);
    await recordMenuChange(tx, {
      actor,
      action: 'menu_item.updated',
      entity: { type: 'menu_item', id },
      before: itemAudit(before),
      after: itemAudit(row),
      requestId: options.requestId,
    });
    return toAdminItem(row, todayIn(options));
  });
};

/** Locks the item, applies one state change and audits it; no change when it is already so. */
const changeItemState = (
  db: Executor,
  actor: AuditActor,
  id: string,
  options: AdminOptions,
  action: string,
  decide: (row: MenuItemRow, today: string) => MenuItemChanges | null,
): Promise<AdminMenuItem> =>
  withTx(db, async (tx) => {
    const today = todayIn(options);
    const before = await lockItemOr404(tx, id);
    const changes = decide(before, today);
    if (changes === null) return toAdminItem(before, today);
    const row = await updateMenuItemRow(tx, id, changes);
    await recordMenuChange(tx, {
      actor,
      action,
      entity: { type: 'menu_item', id },
      before: itemAudit(before),
      after: itemAudit(row),
      requestId: options.requestId,
    });
    return toAdminItem(row, today);
  });

export const setMenuItemArchived = (
  db: Executor,
  actor: AuditActor,
  id: string,
  archived: boolean,
  options: AdminOptions = {},
): Promise<AdminMenuItem> =>
  changeItemState(
    db,
    actor,
    id,
    options,
    archived ? 'menu_item.archived' : 'menu_item.restored',
    (row) =>
      (row.archivedAt !== null) === archived
        ? null
        : { archivedAt: archived ? (options.clock ?? systemClock).now() : null },
  );

/** Sold out for the rest of today (Lagos). It clears itself at Lagos midnight. */
export const markSoldOut = (
  db: Executor,
  actor: AuditActor,
  id: string,
  options: AdminOptions = {},
): Promise<AdminMenuItem> =>
  changeItemState(db, actor, id, options, 'menu_item.sold_out', (row, today) =>
    row.soldOutOn === today ? null : { soldOutOn: today },
  );

/** Available again today. A date from an earlier day is cleared too (it no longer counted). */
export const clearSoldOut = (
  db: Executor,
  actor: AuditActor,
  id: string,
  options: AdminOptions = {},
): Promise<AdminMenuItem> =>
  changeItemState(db, actor, id, options, 'menu_item.sold_out_cleared', (row) =>
    row.soldOutOn === null ? null : { soldOutOn: null },
  );

// ---- Admin: plate options ----
// Same shape as the menu edits above: lock, change, audit, in one transaction.

const optionSlugTaken = (slugGiven: boolean, nameField: 'label' | 'name'): ConstraintErrors => {
  const error = slugGiven
    ? { code: 'CONFLICT' as const, field: 'slug', message: 'That slug is already used.' }
    : {
        code: 'CONFLICT' as const,
        field: nameField,
        message: 'Something with a similar name exists here. Use a different name, or set a slug.',
      };
  return { option_groups_slug_key: error, menu_options_group_slug_key: error };
};

const toAdminOption = (row: MenuOptionRow, today: string): AdminMenuOption => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  priceKobo: row.priceKobo,
  sortOrder: row.sortOrder,
  soldOutToday: row.soldOutOn === today,
  archived: row.archivedAt !== null,
});

const groupAudit = (row: OptionGroupRow) => ({
  slug: row.slug,
  label: row.label,
  min: row.minPicks,
  max: row.maxPicks,
  archived: row.archivedAt !== null,
});
const optionAudit = (row: MenuOptionRow) => ({
  groupId: row.groupId,
  slug: row.slug,
  name: row.name,
  priceKobo: row.priceKobo,
  sortOrder: row.sortOrder,
  soldOutOn: row.soldOutOn,
  archived: row.archivedAt !== null,
});

/** Groups (all, or these) as the admin sees them: options and dishes included. */
const adminGroups = async (
  db: Executor,
  today: string,
  groupIds?: readonly string[],
): Promise<AdminOptionGroup[]> => {
  const { groups, options, links } = await listOptionGroupsForAdmin(db, groupIds);
  return groups.map((group) => ({
    id: group.id,
    slug: group.slug,
    label: group.label,
    min: group.minPicks,
    max: group.maxPicks,
    archived: group.archivedAt !== null,
    options: options
      .filter((option) => option.groupId === group.id)
      .map((option) => toAdminOption(option, today)),
    menuItemIds: links.filter((link) => link.groupId === group.id).map((link) => link.menuItemId),
  }));
};
const adminGroup = async (db: Executor, today: string, id: string) =>
  (await adminGroups(db, today, [id]))[0]!;

/** The fields of `changes` that differ from `row`; empty when the request changes nothing. */
const differing = <T extends object>(row: T, changes: Partial<T>): Partial<T> =>
  Object.fromEntries(
    Object.entries(changes).filter(([key, value]) => row[key as keyof T] !== value),
  ) as Partial<T>;

/** A name or slug already used by an archived row: the owner most likely wants it back. */
const archivedTaken = (what: 'group' | 'option', field: string) =>
  new AppError('CONFLICT', {
    field,
    message: `An archived ${what} already has that name. Restore it instead of adding it again.`,
  });

/** A change that would leave a required group with no option, so its dishes couldn't be ordered. */
const noOptionsLeft = (label: string, field?: string) =>
  new AppError('CONFLICT', {
    ...(field === undefined ? {} : { field }),
    message: `${label} is required, so it needs at least one option (not archived) first.`,
  });

/** How many live options the group has. */
const liveOptions = async (tx: Tx, groupId: string): Promise<number> =>
  (await countLiveOptions(tx, [groupId])).get(groupId) ?? 0;

const lockGroupOr404 = async (tx: Tx, id: string): Promise<OptionGroupRow> => {
  const row = await lockOptionGroup(tx, id);
  if (!row) throw new AppError('NOT_FOUND');
  return row;
};
const lockOptionOr404 = async (tx: Tx, id: string): Promise<MenuOptionRow> => {
  const row = await lockMenuOption(tx, id);
  if (!row) throw new AppError('NOT_FOUND');
  return row;
};

export const listOptionGroupsAdmin = async (
  db: Executor,
  options: AdminOptions = {},
): Promise<AdminOptionGroups> => ({ groups: await adminGroups(db, todayIn(options)) });

export const createOptionGroup = (
  db: Executor,
  actor: AuditActor,
  input: NewOptionGroup,
  options: AdminOptions = {},
): Promise<AdminOptionGroup> => {
  const body = NewOptionGroupBody.parse(input);
  return withTx(
    db,
    async (tx) => {
      const slug = body.slug ?? slugify(body.label);
      if ((await findOptionGroupBySlug(tx, slug))?.archivedAt) {
        throw archivedTaken('group', body.slug === undefined ? 'label' : 'slug');
      }
      const row = await insertOptionGroup(tx, {
        slug,
        label: body.label,
        minPicks: body.min,
        maxPicks: body.max,
      });
      await recordMenuChange(tx, {
        actor,
        action: 'option_group.created',
        entity: { type: 'option_group', id: row.id },
        after: groupAudit(row),
        requestId: options.requestId,
      });
      return adminGroup(tx, todayIn(options), row.id);
    },
    { constraints: optionSlugTaken(body.slug !== undefined, 'label') },
  );
};

/** Changes the label or the rule. The rule is checked against what is stored for the other bound. */
export const updateOptionGroup = (
  db: Executor,
  actor: AuditActor,
  id: string,
  input: OptionGroupPatch,
  options: AdminOptions = {},
): Promise<AdminOptionGroup> => {
  const body = OptionGroupPatchBody.parse(input);
  return withTx(db, async (tx) => {
    const before = await lockGroupOr404(tx, id);
    const changes: OptionGroupChanges = {
      ...(body.label === undefined ? {} : { label: body.label }),
      ...(body.min === undefined ? {} : { minPicks: body.min }),
      ...(body.max === undefined ? {} : { maxPicks: body.max }),
    };
    const min = changes.minPicks ?? before.minPicks;
    const max = changes.maxPicks === undefined ? before.maxPicks : changes.maxPicks;
    if (max !== null && max < min) {
      throw new AppError('VALIDATION_ERROR', {
        field: 'max',
        message: 'The most picks cannot be fewer than the picks required.',
      });
    }
    if (min > before.minPicks && !canBeFilled(min, await liveOptions(tx, id))) {
      throw noOptionsLeft(before.label, 'min');
    }
    const changed = differing(before, changes);
    if (Object.keys(changed).length === 0) return adminGroup(tx, todayIn(options), id);
    const row = await updateOptionGroupRow(tx, id, changed);
    await recordMenuChange(tx, {
      actor,
      action: 'option_group.updated',
      entity: { type: 'option_group', id },
      before: groupAudit(before),
      after: groupAudit(row),
      requestId: options.requestId,
    });
    return adminGroup(tx, todayIn(options), id);
  });
};

/**
 * An archived group leaves every dish it is on (and stops being required); restoring brings it
 * back, so a required group on a dish is restored only while it has an option.
 */
export const setOptionGroupArchived = (
  db: Executor,
  actor: AuditActor,
  id: string,
  archived: boolean,
  options: AdminOptions = {},
): Promise<AdminOptionGroup> =>
  withTx(db, async (tx) => {
    const before = await lockGroupOr404(tx, id);
    if ((before.archivedAt !== null) !== archived) {
      if (
        !archived &&
        !canBeFilled(before.minPicks, await liveOptions(tx, id)) &&
        (await groupIsOnADish(tx, id))
      ) {
        throw noOptionsLeft(before.label);
      }
      const row = await updateOptionGroupRow(tx, id, {
        archivedAt: archived ? (options.clock ?? systemClock).now() : null,
      });
      await recordMenuChange(tx, {
        actor,
        action: archived ? 'option_group.archived' : 'option_group.restored',
        entity: { type: 'option_group', id },
        before: groupAudit(before),
        after: groupAudit(row),
        requestId: options.requestId,
      });
    }
    return adminGroup(tx, todayIn(options), id);
  });

export const createMenuOption = (
  db: Executor,
  actor: AuditActor,
  groupId: string,
  input: NewMenuOption,
  options: AdminOptions = {},
): Promise<AdminMenuOption> => {
  const body = NewMenuOptionBody.parse(input);
  return withTx(
    db,
    async (tx) => {
      const group = await lockGroupOr404(tx, groupId);
      if (group.archivedAt !== null) {
        throw new AppError('CONFLICT', { message: 'That group is archived. Restore it first.' });
      }
      const slug = body.slug ?? slugify(body.name);
      if ((await findMenuOptionBySlug(tx, groupId, slug))?.archivedAt) {
        throw archivedTaken('option', body.slug === undefined ? 'name' : 'slug');
      }
      if (await liveOptionNamed(tx, groupId, body.name)) {
        throw new AppError('CONFLICT', {
          field: 'name',
          message: 'Another option in this group has that name.',
        });
      }
      const row = await insertMenuOption(tx, {
        groupId,
        slug,
        name: body.name,
        priceKobo: kobo(body.priceKobo),
        sortOrder: body.sortOrder,
      });
      await recordMenuChange(tx, {
        actor,
        action: 'menu_option.created',
        entity: { type: 'menu_option', id: row.id },
        after: optionAudit(row),
        requestId: options.requestId,
      });
      return toAdminOption(row, todayIn(options));
    },
    { constraints: optionSlugTaken(body.slug !== undefined, 'name') },
  );
};

const changeOption = (
  db: Executor,
  actor: AuditActor,
  id: string,
  options: AdminOptions,
  action: string,
  decide: (row: MenuOptionRow, today: string) => MenuOptionChanges | null,
  check?: (tx: Tx, row: MenuOptionRow) => Promise<void>,
): Promise<AdminMenuOption> =>
  withTx(db, async (tx) => {
    const today = todayIn(options);
    const before = await lockOptionOr404(tx, id);
    const changes = decide(before, today);
    if (changes === null) return toAdminOption(before, today);
    await check?.(tx, before);
    const row = await updateMenuOptionRow(tx, id, changes);
    await recordMenuChange(tx, {
      actor,
      action,
      entity: { type: 'menu_option', id },
      before: optionAudit(before),
      after: optionAudit(row),
      requestId: options.requestId,
    });
    return toAdminOption(row, today);
  });

/**
 * Name, price or order. A new price applies to the next quote; placed orders keep theirs. A name
 * another live option in the group has is refused; a request that changes nothing records nothing.
 */
export const updateMenuOption = (
  db: Executor,
  actor: AuditActor,
  id: string,
  input: MenuOptionPatch,
  options: AdminOptions = {},
): Promise<AdminMenuOption> => {
  const { priceKobo, ...rest } = MenuOptionPatchBody.parse(input);
  const changes: MenuOptionChanges = {
    ...rest,
    ...(priceKobo === undefined ? {} : { priceKobo: kobo(priceKobo) }),
  };
  return withTx(db, async (tx) => {
    const today = todayIn(options);
    const before = await lockOptionOr404(tx, id);
    const changed = differing(before, changes);
    if (Object.keys(changed).length === 0) return toAdminOption(before, today);
    if (
      changed.name !== undefined &&
      (await liveOptionNamed(tx, before.groupId, changed.name, id))
    ) {
      throw new AppError('CONFLICT', {
        field: 'name',
        message: 'Another option in this group has that name.',
      });
    }
    const row = await updateMenuOptionRow(tx, id, changed);
    await recordMenuChange(tx, {
      actor,
      action: 'menu_option.updated',
      entity: { type: 'menu_option', id },
      before: optionAudit(before),
      after: optionAudit(row),
      requestId: options.requestId,
    });
    return toAdminOption(row, today);
  });
};

/**
 * Refuses archiving the last live option of a required group that is live and on a dish. The group
 * is locked, so two admins archiving its last two options are taken one at a time.
 */
const keepGroupFillable = async (tx: Tx, option: MenuOptionRow): Promise<void> => {
  const group = await lockGroupOr404(tx, option.groupId);
  if (group.archivedAt !== null) return;
  // The option is still live here: archiving it leaves one fewer.
  if (canBeFilled(group.minPicks, (await liveOptions(tx, group.id)) - 1)) return;
  if (await groupIsOnADish(tx, group.id)) {
    throw new AppError('CONFLICT', {
      message:
        `${option.name} is the last option in ${group.label}, which a dish requires. Add another ` +
        `option first, or make ${group.label} optional.`,
    });
  }
};

export const setMenuOptionArchived = (
  db: Executor,
  actor: AuditActor,
  id: string,
  archived: boolean,
  options: AdminOptions = {},
): Promise<AdminMenuOption> =>
  changeOption(
    db,
    actor,
    id,
    options,
    archived ? 'menu_option.archived' : 'menu_option.restored',
    (row) =>
      (row.archivedAt !== null) === archived
        ? null
        : { archivedAt: archived ? (options.clock ?? systemClock).now() : null },
    archived ? keepGroupFillable : undefined,
  );

/** Sold out for the rest of today (Lagos), like a dish. */
export const markOptionSoldOut = (
  db: Executor,
  actor: AuditActor,
  id: string,
  options: AdminOptions = {},
): Promise<AdminMenuOption> =>
  changeOption(db, actor, id, options, 'menu_option.sold_out', (row, today) =>
    row.soldOutOn === today ? null : { soldOutOn: today },
  );

export const clearOptionSoldOut = (
  db: Executor,
  actor: AuditActor,
  id: string,
  options: AdminOptions = {},
): Promise<AdminMenuOption> =>
  changeOption(db, actor, id, options, 'menu_option.sold_out_cleared', (row) =>
    row.soldOutOn === null ? null : { soldOutOn: null },
  );

/**
 * Sets every group a dish offers, in order. A group must exist; an archived one may stay on a dish
 * that already has it but is not added anew. The groups are share-locked, so one being archived
 * meanwhile waits for this to commit.
 */
export const setMenuItemOptionGroups = (
  db: Executor,
  actor: AuditActor,
  menuItemId: string,
  input: MenuItemOptionGroups,
  options: AdminOptions = {},
): Promise<MenuItemOptionGroupsResult> => {
  const { groupIds } = MenuItemOptionGroupsBody.parse(input);
  return withTx(db, async (tx) => {
    await lockItemOr404(tx, menuItemId);
    const before = await listItemGroupIds(tx, menuItemId);
    const found = await shareLockOptionGroups(tx, groupIds);
    if (found.length !== groupIds.length) {
      throw new AppError('NOT_FOUND', { field: 'groupIds', message: 'No such option group.' });
    }
    const added = found.filter((group) => !before.includes(group.id));
    if (added.some((group) => group.archivedAt !== null)) {
      throw new AppError('CONFLICT', {
        field: 'groupIds',
        message: 'That group is archived. Restore it first.',
      });
    }
    // A required group with no option would make the dish impossible to order.
    const live = await countLiveOptions(
      tx,
      added.map((group) => group.id),
    );
    const unfillable = added.find((group) => !canBeFilled(group.minPicks, live.get(group.id) ?? 0));
    if (unfillable) throw noOptionsLeft(unfillable.label, 'groupIds');
    const unchanged =
      before.length === groupIds.length && before.every((id, i) => id === groupIds[i]);
    if (!unchanged) {
      await replaceItemGroups(tx, menuItemId, groupIds);
      await recordMenuChange(tx, {
        actor,
        action: 'menu_item.option_groups_set',
        entity: { type: 'menu_item', id: menuItemId },
        before: { groupIds: before },
        after: { groupIds },
        requestId: options.requestId,
      });
    }
    return { menuItemId, groupIds };
  });
};
