-- 0006_purge_indexes: let the periodic purge find expired rows without a full scan.
--
-- The management purge deletes sessions past expires_at and idempotency keys older than 24
-- hours, in batches, every few minutes. Neither column was indexed, so each batch scanned
-- the whole table. Plain CREATE INDEX because migrations run inside a transaction, where
-- CONCURRENTLY is not allowed.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);
CREATE INDEX idempotency_keys_created_at_idx ON idempotency_keys (created_at);
