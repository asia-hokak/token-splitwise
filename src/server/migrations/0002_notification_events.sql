-- 0002_notification_events: wake listeners when a notification is stored.
--
-- Every insert into notifications sends NOTIFY on channel ts_notifications. PostgreSQL
-- delivers it only when the inserting transaction commits and drops it on rollback, so a
-- listener is never told about a row it cannot read. Identical payloads within one
-- transaction are delivered once; the signal means "re-read", not "one new row".
--
-- The payload is the recipient's user id and nothing else. Any session can LISTEN on the
-- channel, so titles and bodies never travel over it; listeners re-read the rows through
-- their normal, per-user queries.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

CREATE FUNCTION notifications_notify() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('ts_notifications', NEW.user_id::text);
    RETURN NULL;
END;
$$;

CREATE TRIGGER notifications_notify
    AFTER INSERT ON notifications
    FOR EACH ROW EXECUTE FUNCTION notifications_notify();
