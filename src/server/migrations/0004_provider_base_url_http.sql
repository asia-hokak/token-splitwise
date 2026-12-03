-- 0004_provider_base_url_http: let base_url use plain http.
--
-- The contract now allows http for upstreams whose exact host:port is listed in
-- TS_UPSTREAM_ALLOW_INSECURE_HOSTS (empty by default, for reaching a local mock upstream in
-- tests). The database cannot see that setting, so this CHECK is now only a scheme sanity
-- check. Requiring https everywhere else is the application's job, in the SSRF guard that
-- validates every base_url before it is stored or dialled.
--
-- 0001 declared the CHECK inline, so PostgreSQL named it providers_base_url_check. DROP
-- without IF EXISTS makes a wrong name fail the migration instead of leaving the old rule.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

ALTER TABLE providers
    DROP CONSTRAINT providers_base_url_check,
    ADD CONSTRAINT providers_base_url_scheme CHECK (base_url ~ '^https?://');
