import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { Executor, Tx } from '../../../shared/tx';
import {
  staffAccounts,
  staffInvites,
  staffSessions,
  staffUsers,
  type InvitableRole,
  type StaffRole,
} from './tables';

/** Names of the given staff members, by id; ids with no staff row are left out. */
export const findStaffNames = async (
  exec: Executor,
  ids: readonly string[],
): Promise<Map<string, string>> => {
  if (ids.length === 0) return new Map();
  const rows = await exec
    .select({ id: staffUsers.id, name: staffUsers.name })
    .from(staffUsers)
    .where(inArray(staffUsers.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row.name]));
};

// ---- Sign-in counters (fixed 15-minute windows, timed by the database clock) -----------------

export const SIGN_IN_LIMITS = { email: 10, ip: 20, windowMinutes: 15 } as const;
const EMAIL_BUCKET = 'staff_sign_in_email';
const IP_BUCKET = 'staff_sign_in_ip';
const WINDOW = sql.raw(`interval '${SIGN_IN_LIMITS.windowMinutes} minutes'`);

/**
 * Counts one attempt for the email and one for the IP before the password is checked, and returns
 * the new counts. One atomic upsert per counter, so concurrent requests each get their own count:
 * 100 requests sent at once still get only `limit` password checks. A window older than 15 minutes
 * starts again at 1.
 */
export const countSignInAttempt = async (
  exec: Executor,
  keys: { email: string; ip: string },
): Promise<{ email: number; ip: number }> => {
  const { rows } = await exec.execute<{ bucket: string; count: number }>(sql`
    insert into auth_rate_limits as r (bucket, key, window_started_at, count)
    values (${EMAIL_BUCKET}, ${keys.email}, now(), 1), (${IP_BUCKET}, ${keys.ip}, now(), 1)
    on conflict (bucket, key) do update set
      count = case when r.window_started_at <= now() - ${WINDOW} then 1 else r.count + 1 end,
      window_started_at =
        case when r.window_started_at <= now() - ${WINDOW} then now() else r.window_started_at end
    returning bucket, count`);
  const count = (bucket: string) => rows.find((row) => row.bucket === bucket)?.count ?? 0;
  return { email: count(EMAIL_BUCKET), ip: count(IP_BUCKET) };
};

/** A successful sign-in clears the email's count and gives back its attempt on the IP. */
export const forgiveSignIn = async (
  exec: Executor,
  keys: { email: string; ip: string },
): Promise<void> => {
  await exec.execute(
    sql`delete from auth_rate_limits where bucket = ${EMAIL_BUCKET} and key = ${keys.email}`,
  );
  await exec.execute(sql`
    update auth_rate_limits set count = greatest(count - 1, 0)
     where bucket = ${IP_BUCKET} and key = ${keys.ip}`);
};

/**
 * Staff windows that ended are never read again: deleting them caps the table's size. Only staff
 * buckets: customer windows are up to an hour long and are cleaned up by the customer job.
 */
export const deleteExpiredSignInWindows = async (exec: Executor): Promise<number> => {
  const result = await exec.execute(sql`
    delete from auth_rate_limits
     where bucket in (${EMAIL_BUCKET}, ${IP_BUCKET}) and window_started_at <= now() - ${WINDOW}`);
  return result.rowCount ?? 0;
};

// ---- Idle limit ------------------------------------------------------------------------------

export const IDLE_MINUTES = 60;
const TOUCH_EVERY_MINUTES = 5;

/** active: used within the idle limit, by staff not deactivated. stale: last write older than 5 minutes. */
export const sessionActivity = async (
  exec: Executor,
  sessionId: string,
): Promise<{ active: boolean; stale: boolean } | undefined> => {
  const { rows } = await exec.execute<{ active: boolean; stale: boolean }>(sql`
    select s.last_seen_at > now() - ${sql.raw(`interval '${IDLE_MINUTES} minutes'`)}
             and u.deactivated_at is null as active,
           s.last_seen_at < now() - ${sql.raw(`interval '${TOUCH_EVERY_MINUTES} minutes'`)} as stale
      from staff_sessions s join staff_users u on u.id = s.user_id
     where s.id = ${sessionId}`);
  return rows[0];
};

export const touchSession = async (exec: Executor, sessionId: string): Promise<void> => {
  await exec.execute(sql`update staff_sessions set last_seen_at = now() where id = ${sessionId}`);
};

export const deleteSession = async (exec: Executor, sessionId: string): Promise<void> => {
  await exec.execute(sql`delete from staff_sessions where id = ${sessionId}`);
};

export const deleteSessionsOf = async (exec: Executor, userId: string): Promise<void> => {
  await exec.delete(staffSessions).where(eq(staffSessions.userId, userId));
};

// ---- Staff members ---------------------------------------------------------------------------

const memberColumns = {
  id: staffUsers.id,
  name: staffUsers.name,
  email: staffUsers.email,
  role: staffUsers.role,
  active: sql<boolean>`${staffUsers.deactivatedAt} is null`,
};

export type MemberRow = {
  id: string;
  name: string;
  email: string;
  role: StaffRole;
  active: boolean;
};

/** Everyone who is or was staff: active first, then by name. */
export const findMembers = (exec: Executor): Promise<MemberRow[]> =>
  exec
    .select(memberColumns)
    .from(staffUsers)
    .orderBy(sql`${staffUsers.deactivatedAt} is not null`, asc(staffUsers.name), staffUsers.id);

export const isStaffActive = async (exec: Executor, id: string): Promise<boolean> => {
  const rows = await exec
    .select({ id: staffUsers.id })
    .from(staffUsers)
    .where(and(eq(staffUsers.id, id), isNull(staffUsers.deactivatedAt)));
  return rows.length > 0;
};

/** Locks these staff rows, always in id order, so two admins acting on each other can't deadlock. */
export const lockMembers = (tx: Tx, ids: readonly string[]): Promise<MemberRow[]> =>
  tx
    .select(memberColumns)
    .from(staffUsers)
    .where(inArray(staffUsers.id, [...ids]))
    .orderBy(staffUsers.id)
    .for('update');

export const setMemberActive = async (tx: Tx, id: string, active: boolean): Promise<void> => {
  await tx
    .update(staffUsers)
    .set({ deactivatedAt: active ? null : sql`now()`, updatedAt: sql`now()` })
    .where(eq(staffUsers.id, id));
};

// ---- Creating staff --------------------------------------------------------------------------

/** The user and its password ("credential") account, the way Better Auth's sign-up writes them. */
export const insertStaffWithPassword = async (
  tx: Tx,
  input: { email: string; name: string; role: StaffRole; passwordHash: string },
): Promise<{ id: string }> => {
  const [user] = await tx
    .insert(staffUsers)
    .values({ email: input.email, name: input.name, role: input.role })
    .returning({ id: staffUsers.id });
  await tx.insert(staffAccounts).values({
    userId: user!.id,
    accountId: user!.id,
    providerId: 'credential',
    password: input.passwordHash,
  });
  return user!;
};

export const staffEmailExists = async (exec: Executor, email: string): Promise<boolean> => {
  const rows = await exec
    .select({ id: staffUsers.id })
    .from(staffUsers)
    .where(eq(staffUsers.email, email))
    .limit(1);
  return rows.length > 0;
};

// ---- Invites ---------------------------------------------------------------------------------

export const INVITE_HOURS = 48;

export type OpenInvite = { id: string; email: string; role: InvitableRole; expiresAt: Date };

const inviteColumns = {
  id: staffInvites.id,
  email: staffInvites.email,
  role: staffInvites.role,
  expiresAt: staffInvites.expiresAt,
};

/** Revokes the email's open invite, if any, and returns its id. */
export const revokeOpenInvite = async (tx: Tx, email: string): Promise<string | undefined> => {
  const rows = await tx
    .update(staffInvites)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(staffInvites.email, email),
        isNull(staffInvites.acceptedAt),
        isNull(staffInvites.revokedAt),
      ),
    )
    .returning({ id: staffInvites.id });
  return rows[0]?.id;
};

/** Revokes every open invite this staff member sent and returns their ids. */
export const revokeInvitesSentBy = async (tx: Tx, staffId: string): Promise<string[]> => {
  const rows = await tx
    .update(staffInvites)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(staffInvites.invitedBy, staffId),
        isNull(staffInvites.acceptedAt),
        isNull(staffInvites.revokedAt),
      ),
    )
    .returning({ id: staffInvites.id });
  return rows.map((row) => row.id);
};

/** A new invite expiring INVITE_HOURS from now on the database clock. */
export const insertInvite = async (
  tx: Tx,
  input: { email: string; role: InvitableRole; tokenHash: string; invitedBy: string },
): Promise<OpenInvite> => {
  const [invite] = await tx
    .insert(staffInvites)
    .values({
      ...input,
      expiresAt: sql`now() + ${sql.raw(`interval '${INVITE_HOURS} hours'`)}`,
    })
    .returning(inviteColumns);
  return invite!;
};

const usable = (tokenHash: string) =>
  and(
    eq(staffInvites.tokenHash, tokenHash),
    isNull(staffInvites.acceptedAt),
    isNull(staffInvites.revokedAt),
    gt(staffInvites.expiresAt, sql`now()`),
  );

/** The invite behind a token hash if it can still be accepted (a read; nothing is claimed). */
export const findUsableInvite = async (
  exec: Executor,
  tokenHash: string,
): Promise<OpenInvite | undefined> => {
  const rows = await exec.select(inviteColumns).from(staffInvites).where(usable(tokenHash));
  return rows[0];
};

/**
 * Locks the invite if it is still usable. Of two concurrent accepts, the second waits on the row
 * lock, then re-checks the conditions against the committed row and gets nothing.
 */
export const lockUsableInvite = async (
  tx: Tx,
  tokenHash: string,
): Promise<OpenInvite | undefined> => {
  const rows = await tx
    .select(inviteColumns)
    .from(staffInvites)
    .where(usable(tokenHash))
    .for('update');
  return rows[0];
};

/** accepted_at and accepted_user_id are set together (staff_invites_accepted_pair_check). */
export const markInviteAccepted = async (
  tx: Tx,
  inviteId: string,
  userId: string,
): Promise<void> => {
  await tx
    .update(staffInvites)
    .set({ acceptedAt: sql`now()`, acceptedUserId: userId })
    .where(eq(staffInvites.id, inviteId));
};
