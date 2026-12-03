-- 0007_notification_kinds: allow friend_request_accepted and password_changed notifications.
--
-- 0001 declared the CHECK inline, so PostgreSQL named it notifications_kind_check. DROP
-- without IF EXISTS makes a wrong name fail the migration instead of leaving the old rule.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

ALTER TABLE notifications
    DROP CONSTRAINT notifications_kind_check,
    ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
        'friend_request', 'friend_request_accepted', 'password_changed', 'share_request',
        'share_request_decided', 'share_created', 'share_changed', 'share_limit_near',
        'share_limit_reached', 'share_expired', 'settlement_proposed', 'settlement_decided'));
