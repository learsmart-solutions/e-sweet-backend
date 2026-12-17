import type { Db } from '../../shared/db';
import { AppError } from '../../shared/errors';
import { withTx } from '../../shared/tx';
import {
  clearDefault,
  countAddresses,
  deleteAddress,
  findAddress,
  insertAddress,
  listAddresses,
  lockCustomerAddresses,
  promoteNewestToDefault,
  updateAddress,
  type AddressFields,
  type AddressRow,
} from './repo';

/** Enough for home, work, family and a few more; stops one account filling the table. */
export const MAX_ADDRESSES = 10;

export type Address = {
  id: string;
  label: string;
  street: string;
  area: string;
  state: string;
  directions: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};

const toAddress = (row: AddressRow): Address => ({
  id: row.id,
  label: row.label,
  street: row.street,
  area: row.area,
  state: row.state,
  directions: row.directions,
  isDefault: row.isDefault,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const notFound = () => new AppError('NOT_FOUND', { message: 'Address not found.' });

/** The customer's saved addresses: the default first, then the newest. */
export const listMyAddresses = async (db: Db, userId: string): Promise<Address[]> =>
  (await listAddresses(db, userId)).map(toAddress);

/**
 * Saves a new address. The first one is always the default; a later one becomes the default
 * when isDefault is true, and the old default stops being one. At most MAX_ADDRESSES
 * (ADDRESS_LIMIT_REACHED). Fields must already be validated (AddressBody).
 */
export const addAddress = async (
  db: Db,
  userId: string,
  input: Omit<AddressFields, 'directions'> & {
    directions?: string | null;
    isDefault?: boolean;
  },
): Promise<Address> =>
  withTx(db, async (tx) => {
    await lockCustomerAddresses(tx, userId);
    const existing = await countAddresses(tx, userId);
    if (existing >= MAX_ADDRESSES) throw new AppError('ADDRESS_LIMIT_REACHED');
    const isDefault = existing === 0 || input.isDefault === true;
    if (isDefault) await clearDefault(tx, userId);
    const fields: AddressFields = {
      label: input.label,
      street: input.street,
      area: input.area,
      state: input.state,
      directions: input.directions ?? null,
    };
    return toAddress(await insertAddress(tx, userId, { ...fields, isDefault }));
  });

/**
 * Changes any fields of one of the customer's addresses (NOT_FOUND for anyone else's).
 * isDefault true makes it the default; false on the default leaves the customer with none.
 */
export const editAddress = async (
  db: Db,
  userId: string,
  id: string,
  change: Partial<AddressFields> & { isDefault?: boolean },
): Promise<Address> =>
  withTx(db, async (tx) => {
    await lockCustomerAddresses(tx, userId);
    if (!(await findAddress(tx, userId, id))) throw notFound();
    if (change.isDefault === true) await clearDefault(tx, userId, id);
    const row = await updateAddress(tx, userId, id, change);
    if (!row) throw notFound();
    return toAddress(row);
  });

/**
 * Deletes one of the customer's addresses (NOT_FOUND for anyone else's, or one already gone).
 * If it was the default, the newest remaining address becomes the default.
 */
export const removeAddress = async (db: Db, userId: string, id: string): Promise<void> =>
  withTx(db, async (tx) => {
    await lockCustomerAddresses(tx, userId);
    const removed = await deleteAddress(tx, userId, id);
    if (!removed) throw notFound();
    if (removed.isDefault) await promoteNewestToDefault(tx, userId);
  });
