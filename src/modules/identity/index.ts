// Public surface of the identity module. Other modules import only from this file.
export { INVITABLE_ROLES, STAFF_ROLES, type InvitableRole, type StaffRole } from './staff/tables';
export {
  authenticate,
  cleanUpSignInCounters,
  createAdmin,
  staffNames,
  type AuthContext,
  type NewAdmin,
  type Staff,
} from './staff/service';
export {
  adminOnly,
  noStore,
  requireRole,
  requireStaff,
  staffActor,
  staffAuthContext,
} from './staff/middleware';
export { staffRoutes } from './staff/routes';
export { customerRoutes, type CustomerDeps } from './customer/routes';
export { requireCompleteProfile, requireCustomer } from './customer/middleware';
export {
  cleanUpCustomerCounters,
  cleanUpExpiredCodes,
  customerEmailOf,
  type Customer,
} from './customer/service';
export { normaliseNigerianPhone } from './customer/phone';
export type { EmailCodeMessage, EmailCodePurpose, EmailSender } from './customer/email';
export type { SmsCodeMessage, SmsSender } from './customer/sms';
export {
  googleIdTokenVerifier,
  type GoogleClaims,
  type GoogleIdTokenVerifier,
} from './customer/google';
