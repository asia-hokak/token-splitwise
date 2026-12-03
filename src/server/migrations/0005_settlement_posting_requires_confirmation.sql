-- 0005_settlement_posting_requires_confirmation: only a confirmed settlement reaches the ledger,
-- and a decided settlement never changes.
--
-- FOR SHARE blocks a concurrent status change between this check and commit; the FK's own
-- FOR KEY SHARE lock does not, because status is not a key column.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

CREATE FUNCTION ledger_entries_require_confirmed_settlement() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM FROM settlements WHERE id = NEW.settlement_id AND status = 'confirmed' FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'settlement % is not confirmed', NEW.settlement_id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_entries_settlement_confirmed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_entries_settlement_confirmed
    BEFORE INSERT ON ledger_entries
    FOR EACH ROW WHEN (NEW.kind = 'settlement')
    EXECUTE FUNCTION ledger_entries_require_confirmed_settlement();

CREATE FUNCTION settlements_reject_change_after_decision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'settlement % is % and cannot change', OLD.id, OLD.status
        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'settlements_decided_immutable';
END;
$$;

CREATE TRIGGER settlements_decided_immutable
    BEFORE UPDATE ON settlements
    FOR EACH ROW WHEN (OLD.status <> 'pending' AND OLD.* IS DISTINCT FROM NEW.*)
    EXECUTE FUNCTION settlements_reject_change_after_decision();
