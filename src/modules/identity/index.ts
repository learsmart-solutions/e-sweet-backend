// Public surface of the identity module. Other modules import only from this file.
export { INVITABLE_ROLES, STAFF_ROLES, type InvitableRole, type StaffRole } from './tables';
export { authenticate, createAdmin, type AuthContext, type NewAdmin, type Staff } from './service';
export { staffRoutes } from './routes';
