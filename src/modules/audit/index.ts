// Public surface of the audit module. Other modules import only from this file.
export {
  CHANGED,
  PERSONAL_KEY_PARTS,
  isPersonalKey,
  latestAfter,
  record,
  type AuditActor,
  type AuditEntry,
} from './service';
