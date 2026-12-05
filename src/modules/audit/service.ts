import type { Tx } from '../../shared/tx';
import { auditLog } from './tables';

/** Stored in place of a personal value (name, email, phone, address), at any depth. */
export const CHANGED = '[changed]';

/** Keys whose values are never stored, wherever they appear in before or after. */
export const PERSONAL_KEYS: ReadonlySet<string> = new Set([
  'name',
  'email',
  'phone',
  'address',
  'street',
  'directions',
  'firstName',
  'lastName',
]);

export type AuditActor =
  /** A signed-in staff member, with the role they had when they acted. */
  | { type: 'staff'; id: string; role: string }
  /** Something that isn't a person, e.g. the admin:create script. */
  | { type: 'system'; name: string };

export type AuditEntry = {
  actor: AuditActor;
  /** What happened, as entity.verb, e.g. staff_invite.created. */
  action: string;
  entity: { type: string; id: string };
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  requestId?: string;
};

/** Replaces personal values (a present, non-null value under a personal key) at any depth. */
const redact = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(redact);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      PERSONAL_KEYS.has(key) && inner !== null && inner !== undefined ? CHANGED : redact(inner),
    ]),
  );
};

/**
 * Appends one audit row in the caller's transaction, so it commits or rolls back with the change.
 * Personal values are replaced by CHANGED before they are stored.
 */
export const record = async (tx: Tx, entry: AuditEntry): Promise<void> => {
  await tx.insert(auditLog).values({
    actorId: entry.actor.type === 'staff' ? entry.actor.id : null,
    actorRole: entry.actor.type === 'staff' ? entry.actor.role : 'system',
    action: entry.action,
    entityType: entry.entity.type,
    entityId: entry.entity.id,
    before: entry.before ? redact(entry.before) : null,
    after: entry.after ? redact(entry.after) : null,
    requestId: entry.requestId ?? null,
  });
};
