import { staffNames, type Staff } from '../identity';
import {
  boardEntryByCode,
  boardVersion,
  findPaidOrderForReceipt,
  listBoard,
  transitionByCode,
  type BoardEntry,
  type OrderStatus,
} from '../orders';
import { receiptPaymentOf } from '../payments';
import { AppError } from '../../shared/errors';
import { withTx, type Executor } from '../../shared/tx';
import type { Board, BoardOrder, Receipt } from './schemas';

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

/**
 * What contact details this staff member sees on an order (docs: driver assignment, 10 Dec):
 * admin everything; the attendant the phone, for pickup no-shows; a driver both, but only on a
 * delivery they picked up; the chef neither. Pickup orders never carry an address.
 */
const contactFor = (entry: BoardEntry, viewer: Staff) => {
  const own = viewer.role === 'driver' && entry.assignedDriverId === viewer.id;
  return {
    phone:
      viewer.role === 'admin' || viewer.role === 'attendant' || own ? entry.customerPhone : null,
    address: viewer.role === 'admin' || own ? entry.address : null,
  };
};

/** A driver doesn't see another driver's delivery once it has left. */
const visibleTo = (entry: BoardEntry, viewer: Staff) =>
  viewer.role !== 'driver' ||
  entry.status !== 'out_for_delivery' ||
  entry.assignedDriverId === null ||
  entry.assignedDriverId === viewer.id;

/** Moves only the driver holding the delivery (or a non-driver role allowed the move) may make. */
const OWNER_ONLY: ReadonlySet<BoardAction> = new Set(['delivered', 'delivery-failed']);

const iso = (date: Date | null) => date?.toISOString() ?? null;

const toBoardOrder = (entry: BoardEntry, viewer: Staff): BoardOrder => {
  const contact = contactFor(entry, viewer);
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
    phone: contact.phone,
    address: contact.address,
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
  viewer: Staff,
  since: number | undefined,
): Promise<Board | null> => {
  const version = await boardVersion(db);
  if (since === version) return null;
  const entries = await listBoard(db);
  return {
    version,
    orders: entries
      .filter((entry) => visibleTo(entry, viewer))
      .map((entry) => toBoardOrder(entry, viewer)),
  };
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
  if (staff.role === 'driver' && OWNER_ONLY.has(action)) {
    // Nobody else ever takes a delivery over once it has left, so this read can't go stale.
    const before = await boardEntryByCode(db, code);
    if (before?.assignedDriverId && before.assignedDriverId !== staff.id) {
      throw new AppError('FORBIDDEN', { message: 'This delivery is with another driver.' });
    }
  }
  await withTx(db, (tx) =>
    transitionByCode(
      tx,
      code,
      to,
      { kind: 'staff', staffId: staff.id, role: staff.role },
      { from, reason, ...(action === 'out-for-delivery' && { assignDriver: staff.id }) },
    ),
  );
  const entry = await boardEntryByCode(db, code);
  if (!entry) throw new AppError('NOT_FOUND');
  return toBoardOrder(entry, staff);
};

/**
 * The receipt for a paid order, web or counter, as admin and the attendant print or show it.
 * NOT_FOUND for an unknown code or an order never paid; a paid order later rejected or cancelled
 * still has one (its status says so). Amounts are the order's own, never re-priced. Phone and
 * address are always included: the receipt is handed to the customer.
 */
export const getReceipt = async (db: Executor, code: string): Promise<Receipt> => {
  const found = await findPaidOrderForReceipt(db, code);
  if (!found) throw new AppError('NOT_FOUND');
  const payment = await receiptPaymentOf(db, found.id);

  // Who served: who took the counter money, else who entered the order, else who accepted it.
  const candidates = [
    payment?.confirmedByStaffId,
    found.createdByStaffId,
    found.acceptedByStaffId,
  ].filter((id): id is string => typeof id === 'string');
  const names = await staffNames(db, candidates);
  const servedById = candidates.find((id) => names.has(id));

  return {
    ...found.order,
    source: found.source,
    paidAt: (payment?.paidAt ?? found.receivedAt).toISOString(),
    payment: payment
      ? {
          provider: payment.provider,
          channel: payment.channel,
          reference: payment.reference,
          cardLast4: payment.cardLast4,
          amountReceivedKobo: payment.amountReceivedKobo,
          feesKobo: payment.feesKobo,
        }
      : null,
    servedBy: servedById === undefined ? null : { name: names.get(servedById)! },
  };
};
