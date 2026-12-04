package storage_test

import (
	"context"
	"errors"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

const (
	foreignKeyViolation = "23503"
	uniqueViolation     = "23505"
	checkViolation      = "23514"
	restrictViolation   = "23001"
)

// requireViolation checks the constraint name too, so a test cannot pass on the wrong violation.
func requireViolation(t *testing.T, err error, code, constraint string) {
	t.Helper()
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		t.Fatalf("err = %v, want PostgreSQL error %s (%s)", err, code, constraint)
	}
	if pgErr.Code != code || (constraint != "" && pgErr.ConstraintName != constraint) {
		t.Fatalf("got %s on %q (%s), want %s on %q", pgErr.Code, pgErr.ConstraintName, pgErr.Message, code, constraint)
	}
}

// bob lends his provider directly to alice.
type schemaFixture struct {
	pool                                *pgxpool.Pool
	alice, bob, provider, share, rateID string
}

func newSchemaFixture(t *testing.T) schemaFixture {
	t.Helper()
	f := schemaFixture{pool: storagetest.NewDB(t)}
	f.alice = f.id(t, insertUser+" RETURNING id", "alice")
	f.bob = f.id(t, insertUser+" RETURNING id", "bob")
	f.provider = f.id(t, `INSERT INTO providers
		(owner_id, kind, display_name, credential_ciphertext, credential_nonce, credential_key_version)
		VALUES ($1, 'anthropic', 'Bob Anthropic', '\x01', '\x02', 1) RETURNING id`, f.bob)
	f.share = f.id(t, `INSERT INTO shares
		(provider_id, lender_id, grantee_user_id, approval_mode, status, ends_at)
		VALUES ($1, $2, $3, 'auto', 'active', now() + interval '1 day') RETURNING id`,
		f.provider, f.bob, f.alice)
	f.rateID = f.id(t, `INSERT INTO rate_cards
		(provider_kind, model, version, source, effective_from, input_nano_per_mtok, output_nano_per_mtok)
		VALUES ('anthropic', 'm', 'v1', 'test fixture', now(), 3000000000, 15000000000) RETURNING id`)
	return f
}

func (f schemaFixture) id(t *testing.T, sql string, args ...any) string {
	t.Helper()
	var id string
	if err := f.pool.QueryRow(context.Background(), sql, args...).Scan(&id); err != nil {
		t.Fatalf("fixture insert: %v", err)
	}
	return id
}

func (f schemaFixture) exec(sql string, args ...any) error {
	_, err := f.pool.Exec(context.Background(), sql, args...)
	return err
}

const insertShare = `INSERT INTO shares
	(provider_id, lender_id, grantee_user_id, grantee_group_id, approval_mode, status, ends_at)
	VALUES ($1, $2, $3, $4, 'auto', 'active', now() + interval '1 day')`

const insertUsage = `INSERT INTO usage_events
	(request_id, share_id, provider_id, model, borrower_id, lender_id,
	 input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
	 cost_nano, rate_card_id, resolution, own_resource, outcome)
	VALUES ($1, $2, $3, 'm', $4, $5, 10, 20, 0, 0, 0, $6, $7, $8, false, 'completed')`

func (f schemaFixture) resolvedUsage(t *testing.T, requestID string, costNano int64) string {
	t.Helper()
	return f.id(t, insertUsage+" RETURNING id",
		requestID, f.share, f.provider, f.alice, f.bob, costNano, f.rateID, "resolved")
}

const insertUsageLedger = `INSERT INTO ledger_entries
	(kind, debtor_id, creditor_id, amount_nano, usage_event_id) VALUES ('usage', $1, $2, $3, $4)`

func TestSchemaConstraints(t *testing.T) {
	f := newSchemaFixture(t)

	t.Run("duplicate handle is rejected", func(t *testing.T) {
		requireViolation(t, f.exec(insertUser, "alice"), uniqueViolation, "users_handle_key")
	})

	t.Run("upper-case handle is rejected", func(t *testing.T) {
		requireViolation(t, f.exec(insertUser, "Carol"), checkViolation, "users_handle_format")
	})

	t.Run("self friend request is rejected", func(t *testing.T) {
		err := f.exec("INSERT INTO friend_requests (from_user, to_user) VALUES ($1, $1)", f.alice)
		requireViolation(t, err, checkViolation, "friend_requests_not_self")
	})

	t.Run("second pending friend request for the same pair is rejected in either direction", func(t *testing.T) {
		carol := f.id(t, insertUser+" RETURNING id", "carol")
		if err := f.exec("INSERT INTO friend_requests (from_user, to_user) VALUES ($1, $2)", f.alice, carol); err != nil {
			t.Fatal(err)
		}
		err := f.exec("INSERT INTO friend_requests (from_user, to_user) VALUES ($1, $2)", carol, f.alice)
		requireViolation(t, err, uniqueViolation, "friend_requests_one_pending_per_pair")
	})

	t.Run("friendship must be stored as an ordered pair", func(t *testing.T) {
		lo, hi := f.alice, f.bob
		if lo > hi {
			lo, hi = hi, lo
		}
		err := f.exec("INSERT INTO friendships (user_a, user_b) VALUES ($1, $2)", hi, lo)
		requireViolation(t, err, checkViolation, "friendships_ordered_pair")
	})

	t.Run("notification kind is checked", func(t *testing.T) {
		const insertNotification = `INSERT INTO notifications (user_id, kind, title) VALUES ($1, $2, 't')`
		for _, kind := range []string{"friend_request", "friend_request_accepted", "password_changed", "settlement_decided"} {
			if err := f.exec(insertNotification, f.alice, kind); err != nil {
				t.Fatalf("kind %s: %v", kind, err)
			}
		}
		requireViolation(t, f.exec(insertNotification, f.alice, "password_reset"), checkViolation, "notifications_kind_check")
	})

	t.Run("share with both a user and a group grantee is rejected", func(t *testing.T) {
		group := f.id(t, "INSERT INTO groups (name) VALUES ('g') RETURNING id")
		err := f.exec(insertShare, f.provider, f.bob, f.alice, group)
		requireViolation(t, err, checkViolation, "shares_grantee_exactly_one")
	})

	t.Run("share with no grantee is rejected", func(t *testing.T) {
		err := f.exec(insertShare, f.provider, f.bob, nil, nil)
		requireViolation(t, err, checkViolation, "shares_grantee_exactly_one")
	})

	t.Run("share by someone other than the provider owner is rejected", func(t *testing.T) {
		carol := f.id(t, insertUser+" RETURNING id", "carol_lender")
		err := f.exec(insertShare, f.provider, f.alice, carol, nil)
		requireViolation(t, err, foreignKeyViolation, "shares_provider_owner_fk")
	})

	t.Run("share ending before it starts is rejected", func(t *testing.T) {
		err := f.exec(`INSERT INTO shares
			(provider_id, lender_id, grantee_user_id, approval_mode, status, starts_at, ends_at)
			VALUES ($1, $2, $3, 'auto', 'active', now(), now() - interval '1 second')`, f.provider, f.bob, f.alice)
		requireViolation(t, err, checkViolation, "shares_period_valid")
	})

	t.Run("compatible provider base_url must be http or https", func(t *testing.T) {
		const insertCompatible = `INSERT INTO providers
			(owner_id, kind, display_name, base_url, credential_ciphertext, credential_nonce, credential_key_version)
			VALUES ($1, 'openai_compatible', 'Mock upstream', $2, '\x01', '\x02', 1)`
		for _, url := range []string{"https://api.example.com/v1", "http://127.0.0.1:18080/v1"} {
			if err := f.exec(insertCompatible, f.bob, url); err != nil {
				t.Errorf("%s rejected: %v", url, err)
			}
		}
		for _, url := range []string{"ftp://example.com/v1", "example.com/v1"} {
			requireViolation(t, f.exec(insertCompatible, f.bob, url), checkViolation, "providers_base_url_scheme")
		}
	})

	t.Run("provider credential notice about a provider is allowed", func(t *testing.T) {
		if err := f.exec(`INSERT INTO notifications (user_id, kind, title, subject_type, subject_id)
			VALUES ($1, 'provider_credential_problem', 't', 'provider', $2)`, f.bob, f.provider); err != nil {
			t.Fatal(err)
		}
		requireViolation(t, f.exec(`INSERT INTO notifications (user_id, kind, title, subject_type, subject_id)
			VALUES ($1, 'share_expired', 't', 'group', $2)`, f.bob, f.provider), checkViolation, "notifications_subject_type_check")
	})

	t.Run("subscription provider columns must match the kind", func(t *testing.T) {
		const insert = `INSERT INTO providers (owner_id, kind, display_name, base_url, credential_ciphertext,
			credential_nonce, credential_key_version, subscription, credential_type, credential_expires_at,
			credential_account_id_ciphertext, credential_account_id_nonce, wire_apis)
			VALUES ($1, $2, 'p', $3, '\x01', '\x02', 1, $4, $5, $6, $7, $7, $8)`
		var (
			expires = time.Now()
			account = []byte{1}
		)
		ok := []struct {
			kind    string
			baseURL any
			oauth   bool
			expires any
			account any
			wire    any
		}{
			{"github_copilot", nil, true, nil, nil, `{"m": "chat_completions"}`},
			{"github_copilot", "https://api.githubcopilot.com", true, nil, nil, `{"m": "anthropic_messages"}`},
			{"chatgpt_codex", "https://chatgpt.com/backend-api/codex", true, expires, account, nil},
			{"opencode_go", nil, false, nil, nil, `{"m": "responses"}`},
		}
		credentialType := func(oauth bool) string {
			if oauth {
				return "oauth"
			}
			return "api_key"
		}
		for _, c := range ok {
			if err := f.exec(insert, f.bob, c.kind, c.baseURL, true, credentialType(c.oauth), c.expires, c.account, c.wire); err != nil {
				t.Fatalf("%s: %v", c.kind, err)
			}
		}
		for _, c := range []struct {
			name, kind   string
			baseURL      any
			subscription bool
			oauth        bool
			expires      any
			account      any
			wire         any
			constraint   string
		}{
			{"go with a base_url", "opencode_go", "https://opencode.ai/inference/go", true, false, nil, nil, `{}`, "providers_base_url_by_kind"},
			{"anthropic with a base_url", "anthropic", "https://api.anthropic.com", false, false, nil, nil, nil, "providers_base_url_by_kind"},
			{"copilot not a subscription", "github_copilot", nil, false, true, nil, nil, `{}`, "providers_subscription_kinds"},
			{"copilot with an api key", "github_copilot", nil, true, false, nil, nil, `{}`, "providers_credential_type_by_kind"},
			{"openai with oauth", "openai", nil, false, true, nil, nil, nil, "providers_credential_type_by_kind"},
			{"codex without an expiry", "chatgpt_codex", nil, true, true, nil, account, nil, "providers_expiry_iff_codex"},
			{"copilot with an expiry", "github_copilot", nil, true, true, expires, nil, `{}`, "providers_expiry_iff_codex"},
			{"codex without an account id", "chatgpt_codex", nil, true, true, expires, nil, nil, "providers_account_id_iff_codex"},
			{"go with an account id", "opencode_go", nil, true, false, nil, account, `{}`, "providers_account_id_iff_codex"},
			{"go without wire apis", "opencode_go", nil, true, false, nil, nil, nil, "providers_wire_apis_by_kind"},
			{"go with a wire api list", "opencode_go", nil, true, false, nil, nil, `[]`, "providers_wire_apis_by_kind"},
			{"copilot without wire apis", "github_copilot", nil, true, true, nil, nil, nil, "providers_wire_apis_by_kind"},
			{"codex with wire apis", "chatgpt_codex", nil, true, true, expires, account, `{}`, "providers_wire_apis_by_kind"},
		} {
			err := f.exec(insert, f.bob, c.kind, c.baseURL, c.subscription, credentialType(c.oauth), c.expires, c.account, c.wire)
			if err == nil {
				t.Fatalf("%s: accepted", c.name)
			}
			requireViolation(t, err, checkViolation, c.constraint)
		}
	})

	t.Run("resolved usage without a cost is rejected", func(t *testing.T) {
		err := f.exec(insertUsage, "req-no-cost", f.share, f.provider, f.alice, f.bob, nil, nil, "resolved")
		requireViolation(t, err, checkViolation, "usage_events_resolved_iff_costed")
	})

	t.Run("unresolved pricing with a cost is rejected", func(t *testing.T) {
		err := f.exec(insertUsage, "req-unpriced", f.share, f.provider, f.alice, f.bob, int64(5), f.rateID, "unresolved_pricing")
		requireViolation(t, err, checkViolation, "usage_events_resolved_iff_costed")
	})

	t.Run("unresolved usage with token counts is rejected", func(t *testing.T) {
		err := f.exec(insertUsage, "req-unknown", f.share, f.provider, f.alice, f.bob, nil, nil, "unresolved_usage")
		requireViolation(t, err, checkViolation, "usage_events_tokens_iff_usage_known")
	})

	t.Run("a price tier without a rate card is rejected", func(t *testing.T) {
		if err := f.exec(insertUsage, "req-tierless", f.share, f.provider, f.alice, f.bob, nil, nil, "unresolved_pricing"); err != nil {
			t.Fatal(err)
		}
		err := f.exec(`UPDATE usage_events SET rate_card_tier = '>100000' WHERE request_id = 'req-tierless'`)
		requireViolation(t, err, checkViolation, "usage_events_tier_needs_card")
	})

	t.Run("recording the same request twice is rejected", func(t *testing.T) {
		f.resolvedUsage(t, "req-dup", 100)
		err := f.exec(insertUsage, "req-dup", f.share, f.provider, f.alice, f.bob, int64(100), f.rateID, "resolved")
		requireViolation(t, err, uniqueViolation, "usage_events_request_id_key")
	})

	t.Run("ledger entry with debtor equal to creditor is rejected", func(t *testing.T) {
		event := f.resolvedUsage(t, "req-self-ledger", 100)
		err := f.exec(insertUsageLedger, f.alice, f.alice, int64(100), event)
		requireViolation(t, err, checkViolation, "ledger_entries_not_self")
	})

	t.Run("posting the same usage event twice is rejected", func(t *testing.T) {
		event := f.resolvedUsage(t, "req-double-post", 250)
		if err := f.exec(insertUsageLedger, f.alice, f.bob, int64(250), event); err != nil {
			t.Fatalf("first posting: %v", err)
		}
		err := f.exec(insertUsageLedger, f.alice, f.bob, int64(250), event)
		requireViolation(t, err, uniqueViolation, "ledger_entries_usage_event_id_key")
	})

	t.Run("posting an amount or parties that differ from the usage event is rejected", func(t *testing.T) {
		event := f.resolvedUsage(t, "req-mismatch", 300)
		requireViolation(t, f.exec(insertUsageLedger, f.alice, f.bob, int64(301), event),
			foreignKeyViolation, "ledger_entries_usage_fk")
		requireViolation(t, f.exec(insertUsageLedger, f.bob, f.alice, int64(300), event),
			foreignKeyViolation, "ledger_entries_usage_fk")
	})

	t.Run("ledger entry without a source of its kind is rejected", func(t *testing.T) {
		err := f.exec(`INSERT INTO ledger_entries (kind, debtor_id, creditor_id, amount_nano)
			VALUES ('usage', $1, $2, 1)`, f.alice, f.bob)
		requireViolation(t, err, checkViolation, "ledger_entries_source_matches_kind")
	})

	t.Run("ledger entries cannot be updated or deleted", func(t *testing.T) {
		event := f.resolvedUsage(t, "req-append-only", 400)
		if err := f.exec(insertUsageLedger, f.alice, f.bob, int64(400), event); err != nil {
			t.Fatal(err)
		}
		requireViolation(t, f.exec("UPDATE ledger_entries SET occurred_at = now() WHERE usage_event_id = $1", event),
			restrictViolation, "")
		requireViolation(t, f.exec("DELETE FROM ledger_entries WHERE usage_event_id = $1", event),
			restrictViolation, "")
	})

	t.Run("cost of a posted usage event cannot change", func(t *testing.T) {
		event := f.resolvedUsage(t, "req-frozen", 500)
		if err := f.exec(insertUsageLedger, f.alice, f.bob, int64(500), event); err != nil {
			t.Fatal(err)
		}
		err := f.exec("UPDATE usage_events SET cost_nano = 1 WHERE id = $1", event)
		requireViolation(t, err, foreignKeyViolation, "ledger_entries_usage_fk")
	})

	t.Run("settlement posting must mirror the settlement", func(t *testing.T) {
		// alice paid bob 700, so bob (to) is the debtor and alice (from) the creditor.
		settlement := f.id(t, `INSERT INTO settlements (from_id, to_id, amount_nano, status, resolved_at)
			VALUES ($1, $2, 700, 'confirmed', now()) RETURNING id`, f.alice, f.bob)
		const post = `INSERT INTO ledger_entries (kind, debtor_id, creditor_id, amount_nano, settlement_id)
			VALUES ('settlement', $1, $2, 700, $3)`
		requireViolation(t, f.exec(post, f.alice, f.bob, settlement), foreignKeyViolation, "ledger_entries_settlement_fk")
		if err := f.exec(post, f.bob, f.alice, settlement); err != nil {
			t.Fatalf("correct settlement posting: %v", err)
		}
	})

	t.Run("settlement posting requires a confirmed settlement", func(t *testing.T) {
		const post = `INSERT INTO ledger_entries (kind, debtor_id, creditor_id, amount_nano, settlement_id)
			VALUES ('settlement', $1, $2, 800, $3)`
		pending := f.id(t, `INSERT INTO settlements (from_id, to_id, amount_nano)
			VALUES ($1, $2, 800) RETURNING id`, f.alice, f.bob)
		rejected := f.id(t, `INSERT INTO settlements (from_id, to_id, amount_nano, status, resolved_at)
			VALUES ($1, $2, 800, 'rejected', now()) RETURNING id`, f.alice, f.bob)
		for _, id := range []string{pending, rejected} {
			requireViolation(t, f.exec(post, f.bob, f.alice, id), checkViolation, "ledger_entries_settlement_confirmed")
		}

		if err := f.exec(`UPDATE settlements SET status = 'confirmed', resolved_at = now() WHERE id = $1`, pending); err != nil {
			t.Fatalf("confirm pending settlement: %v", err)
		}
		if err := f.exec(post, f.bob, f.alice, pending); err != nil {
			t.Fatalf("post confirmed settlement: %v", err)
		}
	})

	t.Run("a decided settlement cannot change", func(t *testing.T) {
		const insert = `INSERT INTO settlements (from_id, to_id, amount_nano, status, resolved_at)
			VALUES ($1, $2, 900, $3, now()) RETURNING id`
		confirmed := f.id(t, insert, f.alice, f.bob, "confirmed")
		rejected := f.id(t, insert, f.alice, f.bob, "rejected")
		for _, tc := range []struct{ id, set string }{
			{confirmed, "status = 'pending', resolved_at = NULL"},
			{confirmed, "status = 'rejected'"},
			{confirmed, "amount_nano = 901"},
			{confirmed, "note = 'edited'"},
			{rejected, "status = 'confirmed'"},
		} {
			err := f.exec("UPDATE settlements SET "+tc.set+" WHERE id = $1", tc.id)
			requireViolation(t, err, restrictViolation, "settlements_decided_immutable")
		}
		if err := f.exec("UPDATE settlements SET note = note WHERE id = $1", confirmed); err != nil {
			t.Fatalf("no-op update of a decided settlement: %v", err)
		}
	})

	t.Run("other unit rates accept an object of non-negative bigint integers", func(t *testing.T) {
		for _, rates := range []string{
			`{}`,
			`{"cache_write_1h": 600000000}`,
			`{"web_search_requests": 10000000000000, "free_units": 0}`,
			`{"largest": 9223372036854775807}`,
		} {
			if err := f.exec("UPDATE rate_cards SET other_nano_per_mtok = $1 WHERE id = $2", rates, f.rateID); err != nil {
				t.Errorf("%s rejected: %v", rates, err)
			}
		}
	})

	t.Run("other unit rates reject anything else", func(t *testing.T) {
		for _, rates := range []string{
			`{"u": -1}`,
			`{"u": 1.5}`,
			`{"u": 1.0}`,                 // integral value, but would not decode into an int64
			`{"u": 9223372036854775808}`, // overflows bigint
			`{"u": "5"}`,
			`{"u": null}`,
			`{"u": true}`,
			`{"u": {"v": 1}}`,
			`{"": 1}`,
			`{"ok": 1, "u": -1}`,
			`[]`, `[{"u": 1}]`, `5`, `"u"`, `null`,
		} {
			t.Run(rates, func(t *testing.T) {
				err := f.exec("UPDATE rate_cards SET other_nano_per_mtok = $1 WHERE id = $2", rates, f.rateID)
				requireViolation(t, err, checkViolation, "rate_cards_other_rates_valid")
			})
		}
	})

	t.Run("negative money is rejected", func(t *testing.T) {
		requireViolation(t, f.exec("UPDATE shares SET spent_nano = -1 WHERE id = $1", f.share),
			checkViolation, "shares_spent_nonnegative")
		requireViolation(t, f.exec("UPDATE shares SET reserved_nano = -1 WHERE id = $1", f.share),
			checkViolation, "shares_reserved_nonnegative")
		requireViolation(t, f.exec("UPDATE shares SET usd_limit_nano = -1 WHERE id = $1", f.share),
			checkViolation, "shares_usd_limit_positive")
		requireViolation(t, f.exec(insertUsage, "req-negative", f.share, f.provider, f.alice, f.bob, int64(-1), f.rateID, "resolved"),
			checkViolation, "usage_events_cost_nonnegative")
		requireViolation(t, f.exec(`INSERT INTO settlements (from_id, to_id, amount_nano) VALUES ($1, $2, -1)`, f.alice, f.bob),
			checkViolation, "settlements_amount_positive")
		event := f.resolvedUsage(t, "req-negative-ledger", 0)
		requireViolation(t, f.exec(insertUsageLedger, f.alice, f.bob, int64(-5), event),
			checkViolation, "ledger_entries_amount_positive")
		requireViolation(t, f.exec(insertUsageLedger, f.alice, f.bob, int64(0), event),
			checkViolation, "ledger_entries_amount_positive")
	})
}

func TestRateCardOtherRatesDefaultToEmptyForExistingRows(t *testing.T) {
	pool := storagetest.NewEmptyDB(t)
	ctx := context.Background()

	before := fstest.MapFS{}
	for _, name := range []string{"0001_init.sql", "0002_notification_events.sql"} {
		before[name] = &fstest.MapFile{Data: mustReadEmbedded(t, name)}
	}
	if err := storage.MigrateFS(ctx, pool, before); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO rate_cards
		(provider_kind, model, version, source, effective_from, input_nano_per_mtok, output_nano_per_mtok)
		VALUES ('anthropic', 'm', 'v1', 'test fixture', now(), 1, 1)`); err != nil {
		t.Fatal(err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("migrate over an existing rate card: %v", err)
	}

	var rates string
	if err := pool.QueryRow(ctx, "SELECT other_nano_per_mtok::text FROM rate_cards").Scan(&rates); err != nil {
		t.Fatal(err)
	}
	if rates != "{}" {
		t.Fatalf("existing row has other_nano_per_mtok = %s, want {}", rates)
	}
}
