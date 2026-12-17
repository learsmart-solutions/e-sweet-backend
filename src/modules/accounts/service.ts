import type { Db } from '../../shared/db';
import { AppError } from '../../shared/errors';
import { withTx } from '../../shared/tx';
import {
  clearDefault,
  countAddresses,
  deleteAddress,
  findAddress,
  hasDefault,
  insertAddress,
  labelInUse,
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
const labelTaken = () => new AppError('ADDRESS_LABEL_TAKEN', { field: 'label' });

/** The customer's saved addresses: the default first, then the newest. */
export const listMyAddresses = async (db: Db, userId: string): Promise<Address[]> =>
  (await listAddresses(db, userId)).map(toAddress);

/**
 * Saves a new address. Whenever the customer has any addresses, exactly one is the default: the
 * first one always is, and a later one becomes it when isDefault is true (the old one stops being
 * it). Labels are unique per customer whatever the case (ADDRESS_LABEL_TAKEN). At most
 * MAX_ADDRESSES (ADDRESS_LIMIT_REACHED). Fields must already be validated (AddressBody).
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
    if (await labelInUse(tx, userId, input.label)) throw labelTaken();
    const isDefault = input.isDefault === true || !(await hasDefault(tx, userId));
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
 * isDefault true makes it the default. false on the default is a VALIDATION_ERROR, so the
 * customer always keeps exactly one; false on any other address changes nothing. A label another
 * of their addresses uses is ADDRESS_LABEL_TAKEN.
 */
export const editAddress = async (
  db: Db,
  userId: string,
  id: string,
  change: Partial<AddressFields> & { isDefault?: boolean },
): Promise<Address> =>
  withTx(db, async (tx) => {
    await lockCustomerAddresses(tx, userId);
    const current = await findAddress(tx, userId, id);
    if (!current) throw notFound();
    if (change.isDefault === false && current.isDefault) {
      throw new AppError('VALIDATION_ERROR', {
        field: 'isDefault',
        message: 'Choose another address as your default instead.',
      });
    }
    if (change.label !== undefined && (await labelInUse(tx, userId, change.label, id))) {
      throw labelTaken();
    }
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
