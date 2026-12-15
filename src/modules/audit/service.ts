import { and, desc, eq } from 'drizzle-orm';
import type { Executor, Tx } from '../../shared/tx';
import { auditLog } from './tables';

/** Stored in place of a personal value (name, email, phone, address), at any depth. */
export const CHANGED = '[changed]';

/**
 * A key is personal when it contains any of these, in any case: email, customerEmail, phoneNumber,
 * fullName, recipientName, deliveryAddress, STREET... Over-matching (e.g. categoryName) only
 * hides a value from the audit view, which is the safe way to be wrong.
 */
export const PERSONAL_KEY_PARTS = ['name', 'email', 'phone', 'address', 'street', 'directions'];

export const isPersonalKey = (key: string): boolean => {
  const lower = key.toLowerCase();
  return PERSONAL_KEY_PARTS.some((part) => lower.includes(part));
};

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
  /**
   * Top-level keys of before and after that the caller knows are not about a person (a menu
   * item's name, say), stored as they are. Everything else is still redacted, nested keys too.
   */
  keep?: readonly string[];
};

/**
 * Replaces personal values (a present, non-null value under a personal key) at any depth. Keys in
 * keep are left alone, at the top level only.
 */
export const redact = (value: unknown, keep: readonly string[] = []): unknown => {
  if (Array.isArray(value)) return value.map((inner) => redact(inner));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      keep.includes(key)
        ? inner
        : isPersonalKey(key) && inner !== null && inner !== undefined
          ? CHANGED
          : redact(inner),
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
    before: entry.before ? redact(entry.before, entry.keep) : null,
    after: entry.after ? redact(entry.after, entry.keep) : null,
    requestId: entry.requestId ?? null,
  });
};

/**
 * What the latest row for this action on this entity recorded as `after` (personal values already
 * redacted), or undefined when there is none. For reading back a fact only the audit row keeps,
 * e.g. the cash a customer handed over at the counter.
 */
export const latestAfter = async (
  exec: Executor,
  action: string,
  entity: { type: string; id: string },
): Promise<Record<string, unknown> | undefined> => {
  const row = (
    await exec
      .select({ after: auditLog.after })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityType, entity.type),
          eq(auditLog.entityId, entity.id),
          eq(auditLog.action, action),
        ),
      )
      .orderBy(desc(auditLog.at), desc(auditLog.id))
      .limit(1)
  )[0];
  const after = row?.after;
  return after !== null && typeof after === 'object' && !Array.isArray(after)
    ? (after as Record<string, unknown>)
    : undefined;
};
