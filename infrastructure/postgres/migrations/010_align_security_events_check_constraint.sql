-- ==============================================================================
-- NIJAKAVACH Migration 010: Align identity.security_events event_type CHECK
-- Forward-only migration aligning DB CHECK constraint with SecurityEventType enum.
-- ==============================================================================

ALTER TABLE identity.security_events
  DROP CONSTRAINT IF EXISTS security_events_event_type_check;

ALTER TABLE identity.security_events
  ADD CONSTRAINT security_events_event_type_check
  CHECK (event_type IN (
    'LOGIN_SUCCESS',
    'LOGIN_FAILED',
    'PASSWORD_RESET',
    'PASSWORD_RESET_REQUESTED',
    'PASSWORD_RESET_COMPLETED',
    'PASSWORD_CHANGED',
    'ACCOUNT_LOCKED',
    'SESSION_REVOKED',
    'EMAIL_VERIFIED',
    'ACCOUNT_DELETION_REQUESTED'
  ));
