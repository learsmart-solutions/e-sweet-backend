import type { Staff, StaffRole } from '../identity';
import {
  boardEntryByCode,
  boardVersion,
  listBoard,
  transitionByCode,
  type BoardEntry,
  type OrderStatus,
} from '../orders';
import { AppError } from '../../shared/errors';
import { withTx, type Executor } from '../../shared/tx';
import type { Board, BoardOrder } from './schemas';

/**
 * Each move staff make from the board, with the one status it starts from. A tap on a stale
 * screen (or a second tap) finds the order elsewhere and is refused, so no step is ever skipped:
 * delivered and collected both end in completed, but only from their own status.
 * Who may make each move is checked by the routes (MOVE_ROLES in routes.ts).
 */
export const BOARD_ACTIONS = {
  accept: { from: 'received', to: 'preparing' },
  ready: { from: 'preparing', to: 'ready' },
  reject: { from: 'received', to: 'rejected' },
  'out-for-delivery': { from: 'ready', to: 'out_for_delivery' },
  delivered: { from: 'out_for_delivery', to: 'completed' },
  collected: { from: 'ready', to: 'completed' },
  'delivery-failed': { from: 'out_for_delivery', to: 'cancelled' },
  // Staff cancel an order they can't finish. Before acceptance it is a reject; once out, a failed
  // delivery.
  cancel: { from: ['preparing', 'ready'], to: 'cancelled' },
} as const satisfies Record<
  string,
  { from: OrderStatus | readonly OrderStatus[]; to: OrderStatus }
>;
export type BoardAction = keyof typeof BOARD_ACTIONS;

/** Roles that deliver, and so see the customer's phone and address. */
const SEES_CONTACT: ReadonlySet<StaffRole> = new Set(['driver', 'admin']);

const iso = (date: Date | null) => date?.toISOString() ?? null;

const toBoardOrder = (entry: BoardEntry, viewer: StaffRole): BoardOrder => {
  const contact = SEES_CONTACT.has(viewer);
  return {
    code: entry.code,
    callNumber: entry.callNumber,
    status: entry.status,
    source: entry.source,
    fulfilmentType: entry.fulfilmentType,
    receivedAt: iso(entry.receivedAt),
    acceptedAt: iso(entry.acceptedAt),
    readyAt: iso(entry.readyAt),
    outForDeliveryAt: iso(entry.outForDeliveryAt),
    customerName: entry.customerName,
    phone: contact ? entry.customerPhone : null,
    address: contact ? entry.address : null,
    kitchenNote: entry.kitchenNote,
    packCount: entry.packCount,
    items: entry.items,
  };
};

/**
 * The board as this staff member may see it, or null when `since` is the current version
 * (nothing changed). The version is read before the orders: a change landing in between shows in
 * this answer and again in the next, never in neither.
 */
export const getBoard = async (
  db: Executor,
  viewer: StaffRole,
  since: number | undefined,
): Promise<Board | null> => {
  const version = await boardVersion(db);
  if (since === version) return null;
  const entries = await listBoard(db);
  return { version, orders: entries.map((entry) => toBoardOrder(entry, viewer)) };
};

/**
 * Makes one board move on the order with this code, in one transaction, recording the staff
 * member. NOT_FOUND for an unknown code; INVALID_STATE_TRANSITION when the order is not in the
 * move's from-status (already moved, unpaid, or the wrong kind of order). Returns the order as
 * the staff member sees it afterwards.
 */
export const moveOrder = async (
  db: Executor,
  staff: Staff,
  code: string,
  action: BoardAction,
  reason?: string,
): Promise<BoardOrder> => {
  const { from, to } = BOARD_ACTIONS[action];
  await withTx(db, (tx) =>
    transitionByCode(
      tx,
      code,
      to,
      { kind: 'staff', staffId: staff.id, role: staff.role },
      { from, reason },
    ),
  );
  const entry = await boardEntryByCode(db, code);
  if (!entry) throw new AppError('NOT_FOUND');
  return toBoardOrder(entry, staff.role);
};
