-- 0011_subscription_providers: GitHub Copilot, ChatGPT (Codex) and OpenCode Go providers.
--
-- Each new kind is a subscription sign-in shared from OpenCode. credential_type says how the
-- stored credential is sent; an oauth access token may expire (credential_expires_at, only for
-- chatgpt_codex), and chatgpt_codex also needs its account id, sealed by the application like
-- the credential (with a different AAD) under credential_key_version. opencode_go and
-- github_copilot map each model to a wire API. credential_problem_notified makes the owner's
-- "Provider needs attention" notice fire once until the credential is set again; its subject is
-- the provider.
--
-- base_url: openai_compatible requires one, github_copilot and chatgpt_codex may override their
-- default, every other kind has a fixed upstream and stores none.
--
-- 0001 declared the kind and subject CHECKs inline, so PostgreSQL named them providers_kind_check,
-- rate_cards_provider_kind_check, notifications_kind_check and notifications_subject_type_check.
-- DROP without IF EXISTS makes a wrong name fail the migration instead of leaving the old rule.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

ALTER TABLE providers
    ADD COLUMN credential_type text NOT NULL DEFAULT 'api_key'
        CHECK (credential_type IN ('api_key', 'oauth')),
    ADD COLUMN credential_expires_at timestamptz,
    ADD COLUMN credential_account_id_ciphertext bytea
        CHECK (octet_length(credential_account_id_ciphertext) > 0),
    ADD COLUMN credential_account_id_nonce bytea
        CHECK (octet_length(credential_account_id_nonce) > 0),
    ADD COLUMN wire_apis jsonb,
    ADD COLUMN credential_problem_notified boolean NOT NULL DEFAULT false,
    DROP CONSTRAINT providers_kind_check,
    ADD CONSTRAINT providers_kind_check CHECK (kind IN (
        'anthropic', 'openai', 'openai_compatible', 'github_copilot', 'chatgpt_codex', 'opencode_go')),
    DROP CONSTRAINT providers_base_url_iff_compatible,
    ADD CONSTRAINT providers_base_url_by_kind CHECK (CASE kind
        WHEN 'openai_compatible' THEN base_url IS NOT NULL
        WHEN 'github_copilot' THEN true
        WHEN 'chatgpt_codex' THEN true
        ELSE base_url IS NULL END),
    ADD CONSTRAINT providers_subscription_kinds CHECK (
        subscription OR kind NOT IN ('github_copilot', 'chatgpt_codex', 'opencode_go')),
    ADD CONSTRAINT providers_credential_type_by_kind CHECK (
        (credential_type = 'oauth') = (kind IN ('github_copilot', 'chatgpt_codex'))),
    ADD CONSTRAINT providers_expiry_iff_codex CHECK (
        (credential_expires_at IS NOT NULL) = (kind = 'chatgpt_codex')),
    ADD CONSTRAINT providers_account_id_iff_codex CHECK (
        (credential_account_id_ciphertext IS NOT NULL) = (kind = 'chatgpt_codex')
        AND (credential_account_id_nonce IS NOT NULL) = (kind = 'chatgpt_codex')),
    ADD CONSTRAINT providers_wire_apis_by_kind CHECK (
        (wire_apis IS NOT NULL) = (kind IN ('opencode_go', 'github_copilot'))
        AND (wire_apis IS NULL OR jsonb_typeof(wire_apis) = 'object'));

ALTER TABLE rate_cards
    DROP CONSTRAINT rate_cards_provider_kind_check,
    ADD CONSTRAINT rate_cards_provider_kind_check CHECK (provider_kind IN (
        'anthropic', 'openai', 'openai_compatible', 'github_copilot', 'chatgpt_codex', 'opencode_go'));

ALTER TABLE notifications
    DROP CONSTRAINT notifications_kind_check,
    ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
        'friend_request', 'friend_request_accepted', 'password_changed', 'share_request',
        'share_request_decided', 'share_created', 'share_changed', 'share_limit_near',
        'share_limit_reached', 'share_expired', 'provider_credential_problem',
        'settlement_proposed', 'settlement_decided')),
    DROP CONSTRAINT notifications_subject_type_check,
    ADD CONSTRAINT notifications_subject_type_check CHECK (subject_type IN (
        'friend_request', 'share', 'share_request', 'settlement', 'provider'));
