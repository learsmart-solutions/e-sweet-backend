import { bigserial, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Who changed what, written in the same transaction as the change. Insert only: a trigger (in
 * the migration) refuses UPDATE, DELETE and TRUNCATE. Personal fields are stored as "[changed]",
 * never their values, so erasing a person never has to touch this table.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    /** The staff user who acted; null for the system (e.g. the admin:create script). */
    actorId: uuid('actor_id'),
    /** The actor's role at the time, or 'system'. */
    actorRole: text('actor_role').notNull(),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    before: jsonb('before'),
    after: jsonb('after'),
    requestId: text('request_id'),
  },
  (table) => [index('audit_log_entity_idx').on(table.entityType, table.entityId, table.at)],
);
