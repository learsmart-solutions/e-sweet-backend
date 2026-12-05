// Public surface of the identity module. Other modules import only from this file.
export { STAFF_ROLES, type StaffRole } from './tables';
export { authenticate, createAdmin, type AuthContext, type NewAdmin, type Staff } from './service';
export { staffRoutes } from './routes';
