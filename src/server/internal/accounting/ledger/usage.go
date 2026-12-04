package ledger

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type UsageInput struct {
	RequestID    string // the idempotency key
	OccurredAt   time.Time
	ShareID      string
	ProviderID   string
	ProviderKind string
	Model        string
	BorrowerID   string
	LenderID     string
	GroupID      string
	Usage        *accounting.TokenUsage // nil: unresolved_usage, never zero
	// Batch, non-standard tier, regional or fast-mode pricing: unresolved, not mispriced.
	UnmodelledPricing      bool
	Outcome                string // completed | cancelled | upstream_error
	SubscriptionEquivalent bool
}

// RecordUsage is idempotent by RequestID: a replay posts nothing and returns the stored id
// and cost with created == false. It writes only through tx, so the caller commits it
// atomically with settling the share's reservation.
func (*Service) RecordUsage(ctx context.Context, tx pgx.Tx, in UsageInput) (eventID string, cost *accounting.Money, created bool, err error) {
	own := in.BorrowerID == in.LenderID
	switch {
	case in.OccurredAt.IsZero():
		return "", nil, false, errors.New("ledger: record usage: zero occurred-at time")
	case own && in.ShareID != "":
		return "", nil, false, errors.New("ledger: record usage: own-resource use cannot have a share")
	}

	card, cardID, err := LookupRateCard(ctx, tx, in.ProviderKind, in.Model, in.OccurredAt)
	if err != nil {
		return "", nil, false, err
	}
	v := accounting.Price(in.Usage, card)
	if in.UnmodelledPricing && v.Resolution == accounting.Resolved {
		v = accounting.Valuation{Resolution: accounting.UnresolvedPricing}
	}

	var tokens [5]*int64
	var other any // stays untyped nil when absent, which binds SQL NULL
	if v.Resolution != accounting.UnresolvedUsage {
		u := in.Usage
		tokens = [5]*int64{&u.Input, &u.Output, &u.CacheRead, &u.CacheWrite, &u.Reasoning}
		if len(u.Other) > 0 {
			other = u.Other
		}
	}
	var costNano *int64
	var rateCardID, tier any
	if v.Resolution == accounting.Resolved {
		n := v.Cost.Nanos()
		costNano, rateCardID = &n, cardID
		if v.Tier != "" {
			tier = v.Tier
		}
	}

	err = tx.QueryRow(ctx, `INSERT INTO usage_events (request_id, occurred_at, share_id, provider_id, model,
			borrower_id, lender_id, group_id, input_tokens, output_tokens, cache_read_tokens,
			cache_write_tokens, reasoning_tokens, other_tokens, cost_nano, rate_card_id, resolution,
			own_resource, subscription_equivalent, outcome, rate_card_tier)
		VALUES ($1, $2, NULLIF($3::text, '')::uuid, $4, $5, $6, $7, NULLIF($8::text, '')::uuid,
			$9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
		ON CONFLICT (request_id) DO NOTHING
		RETURNING id`,
		in.RequestID, in.OccurredAt, in.ShareID, in.ProviderID, in.Model,
		in.BorrowerID, in.LenderID, in.GroupID, tokens[0], tokens[1], tokens[2],
		tokens[3], tokens[4], other, costNano, rateCardID, string(v.Resolution),
		own, in.SubscriptionEquivalent, in.Outcome, tier).Scan(&eventID)
	if errors.Is(err, pgx.ErrNoRows) {
		var stored *int64
		if err := tx.QueryRow(ctx, `SELECT id, cost_nano FROM usage_events WHERE request_id = $1`,
			in.RequestID).Scan(&eventID, &stored); err != nil {
			return "", nil, false, fmt.Errorf("ledger: read recorded usage: %w", err)
		}
		return eventID, moneyOrNil(stored), false, nil
	}
	if err != nil {
		return "", nil, false, fmt.Errorf("ledger: record usage: %w", err)
	}

	if v.Resolution == accounting.Resolved && !own && *costNano > 0 {
		if _, err := tx.Exec(ctx, `INSERT INTO ledger_entries
				(kind, debtor_id, creditor_id, group_id, amount_nano, usage_event_id, occurred_at)
			VALUES ('usage', $1, $2, NULLIF($3::text, '')::uuid, $4, $5, $6)`,
			in.BorrowerID, in.LenderID, in.GroupID, *costNano, eventID, in.OccurredAt); err != nil {
			return "", nil, false, fmt.Errorf("ledger: post usage: %w", err)
		}
	}
	return eventID, v.Cost, true, nil
}

func moneyOrNil(nanos *int64) *accounting.Money {
	if nanos == nil {
		return nil
	}
	m := accounting.FromNanos(*nanos)
	return &m
}

type UsageEvent struct {
	ID                     string
	OccurredAt             time.Time
	ShareID                string
	ProviderID             string
	Model                  string
	Borrower               api.UserRef
	Lender                 api.UserRef
	GroupID                string
	Tokens                 *accounting.TokenUsage
	Cost                   *accounting.Money // nil unless resolved
	Pricing                *Pricing
	Resolution             accounting.Resolution
	OwnResource            bool
	SubscriptionEquivalent bool
	Outcome                string
}

type Pricing struct {
	Source  string
	Version string
}

type UsageFilter struct {
	Role    string // borrower | lender | any (default)
	ShareID string
	Since   time.Time // inclusive
	Until   time.Time // exclusive
}

func (s *Service) Usage(ctx context.Context, userID string, f UsageFilter, p api.PageParams) ([]UsageEvent, error) {
	if err := checkPage(p); err != nil {
		return nil, err
	}
	role := f.Role
	switch role {
	case "":
		role = "any"
	case "any", "borrower", "lender":
	default:
		return nil, invalid("role", "must be borrower, lender or any")
	}
	if err := optionalID("share_id", f.ShareID); err != nil {
		return nil, err
	}
	if !f.Since.IsZero() && !f.Until.IsZero() && !f.Until.After(f.Since) {
		return nil, invalid("until", "must be after since")
	}

	rows, err := s.pool.Query(ctx, `SELECT ue.id, ue.occurred_at, ue.share_id, ue.provider_id, ue.model,
			b.id, b.handle, b.display_name, l.id, l.handle, l.display_name, ue.group_id,
			ue.input_tokens, ue.output_tokens, ue.cache_read_tokens, ue.cache_write_tokens,
			ue.reasoning_tokens, ue.other_tokens, ue.cost_nano, rc.source, rc.version, ue.rate_card_tier,
			ue.resolution, ue.own_resource, ue.subscription_equivalent, ue.outcome
		FROM usage_events ue
		JOIN users b ON b.id = ue.borrower_id
		JOIN users l ON l.id = ue.lender_id
		LEFT JOIN rate_cards rc ON rc.id = ue.rate_card_id
		WHERE (($2::text <> 'lender' AND ue.borrower_id = $1) OR ($2::text <> 'borrower' AND ue.lender_id = $1))
			AND (NULLIF($3::text, '')::uuid IS NULL OR ue.share_id = NULLIF($3::text, '')::uuid)
			AND ($4::timestamptz IS NULL OR ue.occurred_at >= $4)
			AND ($5::timestamptz IS NULL OR ue.occurred_at < $5)
			AND (NULLIF($6::text, '')::uuid IS NULL OR ue.id < NULLIF($6::text, '')::uuid)
		ORDER BY ue.id DESC
		LIMIT $7`,
		userID, role, f.ShareID, timeOrNil(f.Since), timeOrNil(f.Until), p.Cursor, p.Limit+1)
	if err != nil {
		return nil, fmt.Errorf("ledger: list usage: %w", err)
	}
	defer rows.Close()

	out := []UsageEvent{}
	for rows.Next() {
		var (
			e                                                   UsageEvent
			shareID, groupID, source, version, tier             *string
			input, output, cacheRead, cacheWrite, reasn, costNs *int64
			other                                               []byte
			resolution                                          string
		)
		if err := rows.Scan(&e.ID, &e.OccurredAt, &shareID, &e.ProviderID, &e.Model,
			&e.Borrower.ID, &e.Borrower.Handle, &e.Borrower.DisplayName,
			&e.Lender.ID, &e.Lender.Handle, &e.Lender.DisplayName, &groupID,
			&input, &output, &cacheRead, &cacheWrite, &reasn, &other, &costNs, &source, &version, &tier,
			&resolution, &e.OwnResource, &e.SubscriptionEquivalent, &e.Outcome); err != nil {
			return nil, fmt.Errorf("ledger: scan usage: %w", err)
		}
		e.OccurredAt = e.OccurredAt.UTC()
		e.ShareID, e.GroupID = derefString(shareID), derefString(groupID)
		e.Resolution = accounting.Resolution(resolution)
		if input != nil { // a CHECK makes the five counts all NULL or all set
			e.Tokens = &accounting.TokenUsage{Input: *input, Output: *output, CacheRead: *cacheRead,
				CacheWrite: *cacheWrite, Reasoning: *reasn}
			if other != nil {
				if err := json.Unmarshal(other, &e.Tokens.Other); err != nil {
					return nil, fmt.Errorf("ledger: decode other tokens: %w", err)
				}
			}
		}
		e.Cost = moneyOrNil(costNs)
		if source != nil {
			e.Pricing = &Pricing{Source: *source, Version: *version}
			if tier != nil {
				e.Pricing.Version += "; tier " + *tier
			}
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("ledger: list usage: %w", err)
	}
	return out, nil
}

func timeOrNil(t time.Time) any {
	if t.IsZero() {
		return nil
	}
	return t
}
