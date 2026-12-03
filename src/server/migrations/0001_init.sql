-- 0001_init: the v0 schema.
--
-- Conventions (from the spec):
--   * ids are uuidv7: time-ordered, so `ORDER BY id DESC` is newest-first and the id is a
--     stable pagination cursor.
--   * money is bigint nano-USD (1 USD = 1e9). Never numeric or float.
--   * enumerations are text + CHECK, not CREATE TYPE, so later migrations can widen them
--     with a plain constraint swap.
--   * no prompt or response bodies are stored anywhere.
--   * secrets are stored only as hashes (sessions, proxy keys) or ciphertext (upstream
--     credentials). Token hashes are 32-byte SHA-256 digests of high-entropy tokens.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

-- ---------------------------------------------------------------- identity

CREATE TABLE users (
    id            uuid PRIMARY KEY DEFAULT uuidv7(),
    handle        text NOT NULL UNIQUE
                  CONSTRAINT users_handle_format CHECK (handle ~ '^[a-z0-9_]{3,32}$'),
    display_name  text NOT NULL
                  CONSTRAINT users_display_name_length CHECK (char_length(display_name) BETWEEN 1 AND 64),
    password_hash text NOT NULL CHECK (password_hash <> ''),
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
    id         uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CONSTRAINT sessions_expiry_after_creation CHECK (expires_at > created_at)
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

CREATE TABLE api_keys (
    id           uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
    prefix       text NOT NULL CHECK (char_length(prefix) BETWEEN 1 AND 32),
    key_hash     bytea NOT NULL UNIQUE CHECK (octet_length(key_hash) = 32),
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    revoked_at   timestamptz
);
CREATE INDEX api_keys_user_id_idx ON api_keys (user_id, id DESC);

-- ---------------------------------------------------------------- social

CREATE TABLE friend_requests (
    id           uuid PRIMARY KEY DEFAULT uuidv7(),
    from_user    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    to_user      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    status       text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'accepted', 'declined')),
    created_at   timestamptz NOT NULL DEFAULT now(),
    responded_at timestamptz,
    CONSTRAINT friend_requests_not_self CHECK (from_user <> to_user),
    CONSTRAINT friend_requests_responded_iff_decided CHECK ((status = 'pending') = (responded_at IS NULL))
);
-- At most one pending request per unordered pair, whichever side sent it.
CREATE UNIQUE INDEX friend_requests_one_pending_per_pair
    ON friend_requests (least(from_user, to_user), greatest(from_user, to_user))
    WHERE status = 'pending';
CREATE INDEX friend_requests_to_user_idx ON friend_requests (to_user, id DESC);
CREATE INDEX friend_requests_from_user_idx ON friend_requests (from_user, id DESC);

-- One row per friendship; the pair is stored ordered so (a,b) and (b,a) cannot both exist.
CREATE TABLE friendships (
    user_a     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    user_b     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_a, user_b),
    CONSTRAINT friendships_ordered_pair CHECK (user_a < user_b)
);
CREATE INDEX friendships_user_b_idx ON friendships (user_b);

CREATE TABLE groups (
    id          uuid PRIMARY KEY DEFAULT uuidv7(),
    name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
    description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE group_members (
    group_id  uuid NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
    user_id   uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role      text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    joined_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, user_id)
);
CREATE UNIQUE INDEX group_members_one_owner ON group_members (group_id) WHERE role = 'owner';
CREATE INDEX group_members_user_id_idx ON group_members (user_id, group_id);

-- ---------------------------------------------------------------- providers

CREATE TABLE providers (
    id                     uuid PRIMARY KEY DEFAULT uuidv7(),
    owner_id               uuid NOT NULL REFERENCES users (id),
    kind                   text NOT NULL CHECK (kind IN ('anthropic', 'openai', 'openai_compatible')),
    display_name           text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 64),
    base_url               text CHECK (base_url ~ '^https://'),
    -- Upstream credential, encrypted by the application (never stored in plaintext).
    credential_ciphertext  bytea NOT NULL CHECK (octet_length(credential_ciphertext) > 0),
    credential_nonce       bytea NOT NULL CHECK (octet_length(credential_nonce) > 0),
    credential_key_version integer NOT NULL CHECK (credential_key_version >= 1),
    visibility             text NOT NULL DEFAULT 'private'
                           CHECK (visibility IN ('private', 'friends', 'groups')),
    created_at             timestamptz NOT NULL DEFAULT now(),
    updated_at             timestamptz NOT NULL DEFAULT now(),
    deleted_at             timestamptz,
    -- base_url is required for openai_compatible and meaningless for the first-party kinds.
    CONSTRAINT providers_base_url_iff_compatible CHECK ((kind = 'openai_compatible') = (base_url IS NOT NULL)),
    -- Target for composite FKs that pin a share or usage event to the provider's real owner.
    CONSTRAINT providers_id_owner_key UNIQUE (id, owner_id)
);
CREATE INDEX providers_owner_id_idx ON providers (owner_id, id DESC);

CREATE TABLE provider_models (
    provider_id  uuid NOT NULL REFERENCES providers (id) ON DELETE CASCADE,
    model        text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200),
    display_name text CHECK (char_length(display_name) <= 200),
    PRIMARY KEY (provider_id, model)
);

-- Groups a provider is visible to when visibility = 'groups'. Visibility never grants usage.
CREATE TABLE provider_visible_groups (
    provider_id uuid NOT NULL REFERENCES providers (id) ON DELETE CASCADE,
    group_id    uuid NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
    PRIMARY KEY (provider_id, group_id)
);
CREATE INDEX provider_visible_groups_group_id_idx ON provider_visible_groups (group_id);

-- ---------------------------------------------------------------- sharing

CREATE TABLE shares (
    id                uuid PRIMARY KEY DEFAULT uuidv7(),
    provider_id       uuid NOT NULL,
    lender_id         uuid NOT NULL,
    grantee_user_id   uuid REFERENCES users (id),
    grantee_group_id  uuid REFERENCES groups (id),
    approval_mode     text NOT NULL CHECK (approval_mode IN ('auto', 'ask')),
    status            text NOT NULL
                      CHECK (status IN ('scheduled', 'active', 'paused', 'expired', 'revoked', 'exhausted')),
    starts_at         timestamptz NOT NULL DEFAULT now(),
    ends_at           timestamptz NOT NULL,
    usd_limit_nano    bigint CONSTRAINT shares_usd_limit_positive CHECK (usd_limit_nano > 0),
    request_limit     integer CHECK (request_limit > 0),
    max_output_tokens integer CHECK (max_output_tokens > 0),
    spent_nano        bigint NOT NULL DEFAULT 0 CONSTRAINT shares_spent_nonnegative CHECK (spent_nano >= 0),
    reserved_nano     bigint NOT NULL DEFAULT 0 CONSTRAINT shares_reserved_nonnegative CHECK (reserved_nano >= 0),
    requests_used     integer NOT NULL DEFAULT 0 CHECK (requests_used >= 0),
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    -- The lender must be the provider's owner.
    CONSTRAINT shares_provider_owner_fk FOREIGN KEY (provider_id, lender_id)
        REFERENCES providers (id, owner_id),
    CONSTRAINT shares_grantee_exactly_one CHECK (num_nonnulls(grantee_user_id, grantee_group_id) = 1),
    CONSTRAINT shares_not_to_self CHECK (grantee_user_id <> lender_id),
    CONSTRAINT shares_period_valid CHECK (ends_at > starts_at),
    -- Target for the usage_events composite FK.
    CONSTRAINT shares_id_provider_lender_key UNIQUE (id, provider_id, lender_id)
);
CREATE INDEX shares_lender_id_idx ON shares (lender_id, id DESC);
CREATE INDEX shares_provider_id_idx ON shares (provider_id);
CREATE INDEX shares_grantee_user_id_idx ON shares (grantee_user_id) WHERE grantee_user_id IS NOT NULL;
CREATE INDEX shares_grantee_group_id_idx ON shares (grantee_group_id) WHERE grantee_group_id IS NOT NULL;

CREATE TABLE share_models (
    share_id uuid NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
    model    text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200),
    PRIMARY KEY (share_id, model)
);

-- "Ask" flow. terms / counter_terms hold a ShareTerms object as validated by the API layer.
CREATE TABLE share_requests (
    id            uuid PRIMARY KEY DEFAULT uuidv7(),
    provider_id   uuid NOT NULL,
    requester_id  uuid NOT NULL REFERENCES users (id),
    owner_id      uuid NOT NULL,
    group_id      uuid REFERENCES groups (id),
    status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'countered', 'accepted', 'declined', 'withdrawn')),
    terms         jsonb NOT NULL CHECK (jsonb_typeof(terms) = 'object'),
    counter_terms jsonb CHECK (jsonb_typeof(counter_terms) = 'object'),
    message       text NOT NULL DEFAULT '' CHECK (char_length(message) <= 500),
    share_id      uuid REFERENCES shares (id),
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT share_requests_provider_owner_fk FOREIGN KEY (provider_id, owner_id)
        REFERENCES providers (id, owner_id),
    CONSTRAINT share_requests_not_self CHECK (requester_id <> owner_id),
    CONSTRAINT share_requests_countered_has_terms CHECK (status <> 'countered' OR counter_terms IS NOT NULL),
    CONSTRAINT share_requests_share_iff_accepted CHECK ((status = 'accepted') = (share_id IS NOT NULL))
);
-- One open request per requester, provider and (optional) group; backs Borrowable.pending_request_id.
CREATE UNIQUE INDEX share_requests_one_open
    ON share_requests (provider_id, requester_id, group_id) NULLS NOT DISTINCT
    WHERE status IN ('pending', 'countered');
CREATE INDEX share_requests_owner_id_idx ON share_requests (owner_id, id DESC);
CREATE INDEX share_requests_requester_id_idx ON share_requests (requester_id, id DESC);
CREATE INDEX share_requests_provider_id_idx ON share_requests (provider_id);
CREATE INDEX share_requests_group_id_idx ON share_requests (group_id) WHERE group_id IS NOT NULL;
CREATE INDEX share_requests_share_id_idx ON share_requests (share_id) WHERE share_id IS NOT NULL;

-- ---------------------------------------------------------------- accounting

-- Official API prices, kept forever so historical usage can be re-explained.
-- Rates are nano-USD per million tokens. A NULL category rate means the provider publishes
-- no price for it: usage in that category must stay unresolved_pricing, never zero.
CREATE TABLE rate_cards (
    id                           uuid PRIMARY KEY DEFAULT uuidv7(),
    provider_kind                text NOT NULL CHECK (provider_kind IN ('anthropic', 'openai', 'openai_compatible')),
    model                        text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200),
    version                      text NOT NULL CHECK (char_length(version) BETWEEN 1 AND 64),
    source                       text NOT NULL CHECK (source <> ''),
    effective_from               timestamptz NOT NULL,
    input_nano_per_mtok          bigint NOT NULL CHECK (input_nano_per_mtok >= 0),
    output_nano_per_mtok         bigint NOT NULL CHECK (output_nano_per_mtok >= 0),
    cache_read_nano_per_mtok     bigint CHECK (cache_read_nano_per_mtok >= 0),
    cache_write_nano_per_mtok    bigint CHECK (cache_write_nano_per_mtok >= 0),
    reasoning_nano_per_mtok      bigint CHECK (reasoning_nano_per_mtok >= 0),
    created_at                   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (provider_kind, model, version),
    UNIQUE (provider_kind, model, effective_from)
);

-- One row per proxied request. Token categories are disjoint (see TokenUsage in the contract).
CREATE TABLE usage_events (
    id                      uuid PRIMARY KEY DEFAULT uuidv7(),
    -- Server-generated per proxied request; the unique index makes recording idempotent.
    request_id              text NOT NULL UNIQUE CHECK (char_length(request_id) BETWEEN 1 AND 128),
    occurred_at             timestamptz NOT NULL DEFAULT now(),
    -- NULL only for own-resource use outside any share.
    share_id                uuid,
    provider_id             uuid NOT NULL,
    model                   text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200),
    borrower_id             uuid NOT NULL REFERENCES users (id),
    lender_id               uuid NOT NULL,
    group_id                uuid REFERENCES groups (id),
    input_tokens            bigint CHECK (input_tokens >= 0),
    output_tokens           bigint CHECK (output_tokens >= 0),
    cache_read_tokens       bigint CHECK (cache_read_tokens >= 0),
    cache_write_tokens      bigint CHECK (cache_write_tokens >= 0),
    reasoning_tokens        bigint CHECK (reasoning_tokens >= 0),
    -- Provider-specific billable units not covered above: {"unit": count, ...}.
    other_tokens            jsonb CHECK (jsonb_typeof(other_tokens) = 'object'),
    cost_nano               bigint CONSTRAINT usage_events_cost_nonnegative CHECK (cost_nano >= 0),
    rate_card_id            uuid REFERENCES rate_cards (id),
    resolution              text NOT NULL
                            CHECK (resolution IN ('resolved', 'unresolved_usage', 'unresolved_pricing')),
    own_resource            boolean NOT NULL,
    subscription_equivalent boolean NOT NULL DEFAULT false,
    outcome                 text NOT NULL CHECK (outcome IN ('completed', 'cancelled', 'upstream_error')),
    CONSTRAINT usage_events_provider_owner_fk FOREIGN KEY (provider_id, lender_id)
        REFERENCES providers (id, owner_id),
    -- When a share is involved it must be this provider's share from this lender.
    CONSTRAINT usage_events_share_fk FOREIGN KEY (share_id, provider_id, lender_id)
        REFERENCES shares (id, provider_id, lender_id),
    CONSTRAINT usage_events_share_unless_own CHECK (share_id IS NOT NULL OR own_resource),
    CONSTRAINT usage_events_own_resource_matches CHECK (own_resource = (borrower_id = lender_id)),
    -- A resolved event has a cost and the rate card that produced it; unresolved ones have neither.
    CONSTRAINT usage_events_resolved_iff_costed CHECK (
        (resolution = 'resolved') = (cost_nano IS NOT NULL)
        AND (cost_nano IS NULL) = (rate_card_id IS NULL)
    ),
    -- Token counts are all present or all absent; absent exactly when usage is unknown.
    CONSTRAINT usage_events_tokens_iff_usage_known CHECK (
        num_nulls(input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens)
            = CASE WHEN resolution = 'unresolved_usage' THEN 5 ELSE 0 END
        AND (other_tokens IS NULL OR resolution <> 'unresolved_usage')
    ),
    -- Target for the ledger_entries composite FK.
    CONSTRAINT usage_events_posting_key UNIQUE (id, borrower_id, lender_id, cost_nano)
);
CREATE INDEX usage_events_borrower_id_idx ON usage_events (borrower_id, id DESC);
CREATE INDEX usage_events_lender_id_idx ON usage_events (lender_id, id DESC);
CREATE INDEX usage_events_share_id_idx ON usage_events (share_id, id DESC) WHERE share_id IS NOT NULL;
CREATE INDEX usage_events_provider_id_idx ON usage_events (provider_id);
CREATE INDEX usage_events_group_id_idx ON usage_events (group_id) WHERE group_id IS NOT NULL;
CREATE INDEX usage_events_rate_card_id_idx ON usage_events (rate_card_id) WHERE rate_card_id IS NOT NULL;
CREATE INDEX usage_events_unresolved_idx ON usage_events (borrower_id, lender_id) WHERE resolution <> 'resolved';

CREATE TABLE settlements (
    id          uuid PRIMARY KEY DEFAULT uuidv7(),
    from_id     uuid NOT NULL REFERENCES users (id),
    to_id       uuid NOT NULL REFERENCES users (id),
    group_id    uuid REFERENCES groups (id),
    amount_nano bigint NOT NULL CONSTRAINT settlements_amount_positive CHECK (amount_nano > 0),
    note        text NOT NULL DEFAULT '' CHECK (char_length(note) <= 200),
    status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    CONSTRAINT settlements_not_self CHECK (from_id <> to_id),
    CONSTRAINT settlements_resolved_iff_decided CHECK ((status = 'pending') = (resolved_at IS NULL)),
    -- Target for the ledger_entries composite FK.
    CONSTRAINT settlements_posting_key UNIQUE (id, from_id, to_id, amount_nano)
);
CREATE INDEX settlements_from_id_idx ON settlements (from_id, id DESC);
CREATE INDEX settlements_to_id_idx ON settlements (to_id, id DESC);
CREATE INDEX settlements_group_id_idx ON settlements (group_id) WHERE group_id IS NOT NULL;

-- Append-only balance ledger. Each row reads "debtor owes creditor amount_nano".
--   usage:      debtor = borrower, creditor = lender, amount = the usage event's cost.
--   settlement: from_id paid to_id, so debtor = to_id, creditor = from_id (it offsets debt).
-- The unique source columns make posting idempotent, and the composite FKs make the
-- parties and amount match the source row exactly.
CREATE TABLE ledger_entries (
    id             uuid PRIMARY KEY DEFAULT uuidv7(),
    kind           text NOT NULL CHECK (kind IN ('usage', 'settlement')),
    debtor_id      uuid NOT NULL REFERENCES users (id),
    creditor_id    uuid NOT NULL REFERENCES users (id),
    group_id       uuid REFERENCES groups (id),
    amount_nano    bigint NOT NULL CONSTRAINT ledger_entries_amount_positive CHECK (amount_nano > 0),
    usage_event_id uuid UNIQUE,
    settlement_id  uuid UNIQUE,
    occurred_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ledger_entries_not_self CHECK (debtor_id <> creditor_id),
    CONSTRAINT ledger_entries_source_matches_kind CHECK (
        (kind = 'usage' AND usage_event_id IS NOT NULL AND settlement_id IS NULL)
        OR (kind = 'settlement' AND settlement_id IS NOT NULL AND usage_event_id IS NULL)
    ),
    CONSTRAINT ledger_entries_usage_fk FOREIGN KEY (usage_event_id, debtor_id, creditor_id, amount_nano)
        REFERENCES usage_events (id, borrower_id, lender_id, cost_nano),
    CONSTRAINT ledger_entries_settlement_fk FOREIGN KEY (settlement_id, creditor_id, debtor_id, amount_nano)
        REFERENCES settlements (id, from_id, to_id, amount_nano)
);
CREATE INDEX ledger_entries_debtor_id_idx ON ledger_entries (debtor_id, id DESC);
CREATE INDEX ledger_entries_creditor_id_idx ON ledger_entries (creditor_id, id DESC);
CREATE INDEX ledger_entries_group_id_idx ON ledger_entries (group_id) WHERE group_id IS NOT NULL;

CREATE FUNCTION ledger_entries_reject_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'ledger_entries is append-only'
        USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER ledger_entries_append_only
    BEFORE UPDATE OR DELETE ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION ledger_entries_reject_change();

CREATE TRIGGER ledger_entries_no_truncate
    BEFORE TRUNCATE ON ledger_entries
    FOR EACH STATEMENT EXECUTE FUNCTION ledger_entries_reject_change();

-- ---------------------------------------------------------------- notifications

CREATE TABLE notifications (
    id           uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    kind         text NOT NULL CHECK (kind IN (
                     'friend_request', 'share_request', 'share_request_decided', 'share_created',
                     'share_changed', 'share_limit_near', 'share_limit_reached', 'share_expired',
                     'settlement_proposed', 'settlement_decided')),
    title        text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    body         text NOT NULL DEFAULT '' CHECK (char_length(body) <= 2000),
    subject_type text CHECK (subject_type IN ('friend_request', 'share', 'share_request', 'settlement')),
    subject_id   uuid,
    created_at   timestamptz NOT NULL DEFAULT now(),
    read_at      timestamptz,
    CONSTRAINT notifications_subject_complete CHECK ((subject_type IS NULL) = (subject_id IS NULL))
);
CREATE INDEX notifications_user_id_idx ON notifications (user_id, id DESC);
CREATE INDEX notifications_unread_idx ON notifications (user_id, id DESC) WHERE read_at IS NULL;

-- ---------------------------------------------------------------- idempotency

-- Idempotency-Key replay store. A row with NULL response is a request still in flight.
CREATE TABLE idempotency_keys (
    user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    key             text NOT NULL CHECK (char_length(key) BETWEEN 8 AND 128),
    request_hash    bytea NOT NULL CHECK (octet_length(request_hash) = 32),
    response_status smallint CHECK (response_status BETWEEN 100 AND 599),
    response        jsonb,
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, key),
    CONSTRAINT idempotency_keys_response_complete CHECK ((response_status IS NULL) = (response IS NULL))
);
