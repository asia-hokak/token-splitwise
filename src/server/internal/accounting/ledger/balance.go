package ledger

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type Counterparty struct {
	Type        string // user (direct entries) | group (group entries)
	ID          string
	DisplayName string
}

type BalanceEntry struct {
	Counterparty Counterparty
	Net          accounting.Money // positive: they owe you
}

type BalanceSummary struct {
	Total           accounting.Money
	YouOwe          accounting.Money // positive amount
	YouAreOwed      accounting.Money
	Entries         []BalanceEntry
	UnresolvedCount int64
}

func (s *Service) Balances(ctx context.Context, userID string) (BalanceSummary, error) {
	// Creditor rows count +, debtor rows -. sum() is numeric, so the bigint cast raises on
	// overflow instead of wrapping; amount_nano > 0, so negating it cannot overflow.
	rows, err := s.pool.Query(ctx, `WITH mine AS (
			SELECT group_id, debtor_id AS other_id, amount_nano AS signed
			FROM ledger_entries WHERE creditor_id = $1
			UNION ALL
			SELECT group_id, creditor_id, -amount_nano
			FROM ledger_entries WHERE debtor_id = $1
		), nets AS (
			SELECT group_id, CASE WHEN group_id IS NULL THEN other_id END AS user_id,
				sum(signed)::bigint AS net
			FROM mine
			GROUP BY 1, 2
		)
		SELECT CASE WHEN n.group_id IS NULL THEN 'user' ELSE 'group' END,
			coalesce(n.group_id, n.user_id), coalesce(g.name, u.display_name), n.net
		FROM nets n
		LEFT JOIN groups g ON g.id = n.group_id
		LEFT JOIN users u ON u.id = n.user_id
		WHERE n.net <> 0
		ORDER BY n.group_id IS NOT NULL, 3, 2`, userID)
	if err != nil {
		return BalanceSummary{}, balanceErr(err)
	}
	defer rows.Close()

	sum := BalanceSummary{Entries: []BalanceEntry{}}
	for rows.Next() {
		var e BalanceEntry
		var net int64
		if err := rows.Scan(&e.Counterparty.Type, &e.Counterparty.ID, &e.Counterparty.DisplayName, &net); err != nil {
			return BalanceSummary{}, balanceErr(err)
		}
		e.Net = accounting.FromNanos(net)
		if sum.Total, err = sum.Total.Add(e.Net); err != nil {
			return BalanceSummary{}, fmt.Errorf("ledger: balance total: %w", err)
		}
		if net > 0 {
			sum.YouAreOwed, err = sum.YouAreOwed.Add(e.Net)
		} else {
			sum.YouOwe, err = sum.YouOwe.Sub(e.Net)
		}
		if err != nil {
			return BalanceSummary{}, fmt.Errorf("ledger: balance total: %w", err)
		}
		sum.Entries = append(sum.Entries, e)
	}
	if err := rows.Err(); err != nil {
		return BalanceSummary{}, balanceErr(err)
	}

	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM usage_events
		WHERE (borrower_id = $1 OR lender_id = $1) AND NOT own_resource AND resolution <> 'resolved'`,
		userID).Scan(&sum.UnresolvedCount); err != nil {
		return BalanceSummary{}, fmt.Errorf("ledger: count unresolved usage: %w", err)
	}
	return sum, nil
}

func balanceErr(err error) error {
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok && pgErr.Code == "22003" {
		return fmt.Errorf("ledger: balances: %w", accounting.ErrOverflow)
	}
	return fmt.Errorf("ledger: balances: %w", err)
}

// Expense is one ledger entry: Debtor owes Creditor Amount.
type Expense struct {
	ID           string
	Kind         string // usage | settlement
	OccurredAt   time.Time
	Debtor       api.UserRef
	Creditor     api.UserRef
	GroupID      string
	Amount       accounting.Money
	UsageEventID string
	SettlementID string
}

// Expenses filters by counterpartyID across direct and group entries alike.
func (s *Service) Expenses(ctx context.Context, userID, counterpartyID, groupID string, p api.PageParams) ([]Expense, error) {
	if err := checkPage(p); err != nil {
		return nil, err
	}
	if err := optionalID("counterparty_id", counterpartyID); err != nil {
		return nil, err
	}
	if err := optionalID("group_id", groupID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT le.id, le.kind, le.occurred_at,
			d.id, d.handle, d.display_name, c.id, c.handle, c.display_name,
			le.group_id, le.amount_nano, le.usage_event_id, le.settlement_id
		FROM ledger_entries le
		JOIN users d ON d.id = le.debtor_id
		JOIN users c ON c.id = le.creditor_id
		WHERE (le.debtor_id = $1 OR le.creditor_id = $1)
			AND (NULLIF($2::text, '')::uuid IS NULL
				OR (le.debtor_id = $1 AND le.creditor_id = NULLIF($2::text, '')::uuid)
				OR (le.creditor_id = $1 AND le.debtor_id = NULLIF($2::text, '')::uuid))
			AND (NULLIF($3::text, '')::uuid IS NULL OR le.group_id = NULLIF($3::text, '')::uuid)
			AND (NULLIF($4::text, '')::uuid IS NULL OR le.id < NULLIF($4::text, '')::uuid)
		ORDER BY le.id DESC
		LIMIT $5`, userID, counterpartyID, groupID, p.Cursor, p.Limit+1)
	if err != nil {
		return nil, fmt.Errorf("ledger: list expenses: %w", err)
	}
	defer rows.Close()
	out := []Expense{}
	for rows.Next() {
		var (
			e                              Expense
			groupID, usageID, settlementID *string
			amount                         int64
		)
		if err := rows.Scan(&e.ID, &e.Kind, &e.OccurredAt,
			&e.Debtor.ID, &e.Debtor.Handle, &e.Debtor.DisplayName,
			&e.Creditor.ID, &e.Creditor.Handle, &e.Creditor.DisplayName,
			&groupID, &amount, &usageID, &settlementID); err != nil {
			return nil, fmt.Errorf("ledger: scan expense: %w", err)
		}
		e.OccurredAt = e.OccurredAt.UTC()
		e.GroupID, e.UsageEventID, e.SettlementID = derefString(groupID), derefString(usageID), derefString(settlementID)
		e.Amount = accounting.FromNanos(amount)
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("ledger: list expenses: %w", err)
	}
	return out, nil
}
