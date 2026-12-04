package ledger

import (
	"context"
	"errors"
	"fmt"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const (
	SettlementPending   = "pending"
	SettlementConfirmed = "confirmed"
	SettlementRejected  = "rejected"
)

const MaxNoteLength = 200

type Settlement struct {
	ID         string
	From       api.UserRef
	To         api.UserRef
	GroupID    string
	Amount     accounting.Money
	Note       string
	Status     string
	CreatedAt  time.Time
	ResolvedAt *time.Time
}

// CreateSettlement needs the parties to be friends, or both members of groupID when set, or
// to still have a non-zero balance in that scope; otherwise ErrNotFound, so strangers and
// foreign groups cannot be probed.
func (s *Service) CreateSettlement(ctx context.Context, fromID, toID, groupID string, amount accounting.Money, note string) (Settlement, error) {
	fields := map[string]string{}
	switch {
	case !isID(toID):
		fields["to_user_id"] = "must be a valid id"
	case toID == fromID:
		fields["to_user_id"] = "cannot be yourself"
	}
	if groupID != "" && !isID(groupID) {
		fields["group_id"] = "must be a valid id"
	}
	if amount.Nanos() <= 0 {
		fields["amount"] = "must be greater than zero"
	}
	if !utf8.ValidString(note) || utf8.RuneCountInString(note) > MaxNoteLength {
		fields["note"] = "must be at most 200 characters"
	} else if api.HasBidiControl(note) {
		fields["note"] = api.BidiControlMessage
	}
	if len(fields) > 0 {
		return Settlement{}, &api.ValidationError{Fields: fields}
	}

	var out Settlement
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		related, err := partiesRelated(ctx, tx, fromID, toID, groupID)
		if err != nil {
			return err
		}
		if !related {
			return ErrNotFound
		}
		var id string
		if err := tx.QueryRow(ctx, `INSERT INTO settlements (from_id, to_id, group_id, amount_nano, note)
			VALUES ($1, $2, NULLIF($3::text, '')::uuid, $4, $5) RETURNING id`,
			fromID, toID, groupID, amount.Nanos(), note).Scan(&id); err != nil {
			return fmt.Errorf("ledger: insert settlement: %w", err)
		}
		if out, err = getSettlement(ctx, tx, id); err != nil {
			return err
		}
		return storage.InsertNotification(ctx, tx, storage.Notification{
			UserID:      toID,
			Kind:        "settlement_proposed",
			Title:       "Payment to confirm",
			Body:        fmt.Sprintf("%s says they paid you %s USD. Confirm or reject it.", out.From.DisplayName, out.Amount),
			SubjectType: "settlement",
			SubjectID:   id,
		})
	})
	return out, err
}

func partiesRelated(ctx context.Context, tx pgx.Tx, a, b, groupID string) (bool, error) {
	related := `EXISTS (SELECT 1 FROM friendships
		WHERE user_a = least($1::uuid, $2::uuid) AND user_b = greatest($1::uuid, $2::uuid))`
	if groupID != "" {
		related = `(SELECT count(*) = 2 FROM group_members
			WHERE group_id = NULLIF($3::text, '')::uuid AND user_id IN ($1, $2))`
	}
	var ok bool
	err := tx.QueryRow(ctx, `SELECT `+related+` OR COALESCE((
			SELECT sum(CASE WHEN creditor_id = $1 THEN amount_nano ELSE -amount_nano END)
			FROM ledger_entries
			WHERE group_id IS NOT DISTINCT FROM NULLIF($3::text, '')::uuid
				AND ((debtor_id = $1 AND creditor_id = $2) OR (debtor_id = $2 AND creditor_id = $1))
		), 0) <> 0`, a, b, groupID).Scan(&ok)
	if err != nil {
		return false, fmt.Errorf("ledger: check settlement parties: %w", err)
	}
	return ok, nil
}

// RespondSettlement lets only the recipient decide: the proposer gets ErrForbidden, others
// ErrNotFound. Only confirming posts to the ledger.
func (s *Service) RespondSettlement(ctx context.Context, actorID, settlementID string, confirm bool) (Settlement, error) {
	if !isID(settlementID) {
		return Settlement{}, ErrNotFound
	}
	status, verb := SettlementRejected, "rejected"
	if confirm {
		status, verb = SettlementConfirmed, "confirmed"
	}

	var out Settlement
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		// The row lock makes a concurrent second response see the decision: posted once.
		var fromID, current string
		err := tx.QueryRow(ctx, `SELECT from_id, status FROM settlements
			WHERE id = $1 AND (from_id = $2 OR to_id = $2) FOR UPDATE`,
			settlementID, actorID).Scan(&fromID, &current)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return ErrNotFound
		case err != nil:
			return fmt.Errorf("ledger: lock settlement: %w", err)
		case fromID == actorID:
			return ErrForbidden
		case current == SettlementConfirmed:
			return conflict("You already confirmed this payment.")
		case current != SettlementPending:
			return conflict("You already rejected this payment.")
		}

		if _, err := tx.Exec(ctx, `UPDATE settlements SET status = $2, resolved_at = now() WHERE id = $1`,
			settlementID, status); err != nil {
			return fmt.Errorf("ledger: decide settlement: %w", err)
		}
		if confirm {
			// from paid to, so to owes from: this offsets from's debt.
			if _, err := tx.Exec(ctx, `INSERT INTO ledger_entries
					(kind, debtor_id, creditor_id, group_id, amount_nano, settlement_id)
				SELECT 'settlement', to_id, from_id, group_id, amount_nano, id
				FROM settlements WHERE id = $1`, settlementID); err != nil {
				return fmt.Errorf("ledger: post settlement: %w", err)
			}
		}
		if out, err = getSettlement(ctx, tx, settlementID); err != nil {
			return err
		}
		return storage.InsertNotification(ctx, tx, storage.Notification{
			UserID:      fromID,
			Kind:        "settlement_decided",
			Title:       "Payment " + verb,
			Body:        fmt.Sprintf("%s %s your payment of %s USD.", out.To.DisplayName, verb, out.Amount),
			SubjectType: "settlement",
			SubjectID:   settlementID,
		})
	})
	return out, err
}

func (s *Service) Settlements(ctx context.Context, userID string, p api.PageParams) ([]Settlement, error) {
	if err := checkPage(p); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, settlementSelect+`
		WHERE (s.from_id = $1 OR s.to_id = $1)
			AND (NULLIF($2::text, '')::uuid IS NULL OR s.id < NULLIF($2::text, '')::uuid)
		ORDER BY s.id DESC
		LIMIT $3`, userID, p.Cursor, p.Limit+1)
	if err != nil {
		return nil, fmt.Errorf("ledger: list settlements: %w", err)
	}
	defer rows.Close()
	out := []Settlement{}
	for rows.Next() {
		st, err := scanSettlement(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("ledger: list settlements: %w", err)
	}
	return out, nil
}

const settlementSelect = `SELECT s.id, f.id, f.handle, f.display_name, t.id, t.handle, t.display_name,
		s.group_id, s.amount_nano, s.note, s.status, s.created_at, s.resolved_at
	FROM settlements s
	JOIN users f ON f.id = s.from_id
	JOIN users t ON t.id = s.to_id`

func getSettlement(ctx context.Context, tx pgx.Tx, id string) (Settlement, error) {
	return scanSettlement(tx.QueryRow(ctx, settlementSelect+` WHERE s.id = $1`, id))
}

func scanSettlement(row pgx.Row) (Settlement, error) {
	var (
		st      Settlement
		groupID *string
		amount  int64
	)
	if err := row.Scan(&st.ID, &st.From.ID, &st.From.Handle, &st.From.DisplayName,
		&st.To.ID, &st.To.Handle, &st.To.DisplayName, &groupID, &amount, &st.Note, &st.Status,
		&st.CreatedAt, &st.ResolvedAt); err != nil {
		return Settlement{}, fmt.Errorf("ledger: read settlement: %w", err)
	}
	st.GroupID = derefString(groupID)
	st.Amount = accounting.FromNanos(amount)
	st.CreatedAt = st.CreatedAt.UTC()
	if st.ResolvedAt != nil {
		t := st.ResolvedAt.UTC()
		st.ResolvedAt = &t
	}
	return st, nil
}
