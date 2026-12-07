// Public surface of the identity module. Other modules import only from this file.
export { INVITABLE_ROLES, STAFF_ROLES, type InvitableRole, type StaffRole } from './tables';
export {
  authenticate,
  cleanUpSignInCounters,
  createAdmin,
  type AuthContext,
  type NewAdmin,
  type Staff,
} from './service';
export {
  adminOnly,
  noStore,
  requireRole,
  requireStaff,
  staffActor,
  staffAuthContext,
} from './middleware';
export { staffRoutes } from './routes';
export { customerRoutes, type CustomerDeps } from './customerRoutes';
export { requireCompleteProfile, requireCustomer } from './customerMiddleware';
export { cleanUpCustomerCounters, type Customer } from './customerService';
export type { EmailCodeMessage, EmailCodePurpose, EmailSender } from './email';
export { googleIdTokenVerifier, type GoogleClaims, type GoogleIdTokenVerifier } from './google';
