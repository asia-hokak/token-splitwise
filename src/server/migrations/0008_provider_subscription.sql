-- 0008_provider_subscription: let an owner mark a provider as a subscription resource.
--
-- Admission copies the flag into usage_events.subscription_equivalent, so toggling it changes
-- only later usage. It does not change pricing, cost or debt.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

ALTER TABLE providers ADD COLUMN subscription boolean NOT NULL DEFAULT false;
