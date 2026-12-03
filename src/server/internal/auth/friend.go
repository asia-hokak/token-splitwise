package auth

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

type friendRequest struct {
	ID        string
	From      userRef
	To        userRef
	Status    string
	CreatedAt time.Time
}

type friend struct {
	User  userRef
	Since time.Time
	Net   accounting.Money // direct and group entries; positive means the friend owes the caller
}

const friendRequestColumns = `r.id, f.id, f.handle, f.display_name, t.id, t.handle, t.display_name, r.status, r.created_at`

func scanFriendRequest(row pgx.Row) (friendRequest, error) {
	var fr friendRequest
	err := row.Scan(&fr.ID, &fr.From.ID, &fr.From.Handle, &fr.From.DisplayName,
		&fr.To.ID, &fr.To.Handle, &fr.To.DisplayName, &fr.Status, &fr.CreatedAt)
	return fr, err
}

func areFriends(ctx context.Context, q storage.Querier, a, b string) (bool, error) {
	var ok bool
	err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM friendships
		WHERE user_a = least($1::uuid, $2::uuid) AND user_b = greatest($1::uuid, $2::uuid))`, a, b,
	).Scan(&ok)
	if err != nil {
		return false, fmt.Errorf("auth: check friendship: %w", err)
	}
	return ok, nil
}

func (s *Service) sendFriendRequest(ctx context.Context, fromID, toHandle string) (friendRequest, error) {
	if err := checkHandle(toHandle); err != nil {
		return friendRequest{}, err
	}
	var fr friendRequest
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var toID string
		err := tx.QueryRow(ctx, `SELECT id FROM users WHERE handle = $1`, toHandle).Scan(&toID)
		if errors.Is(err, pgx.ErrNoRows) {
			return errNotFound
		}
		if err != nil {
			return fmt.Errorf("auth: find user: %w", err)
		}
		if toID == fromID {
			return invalid("handle", "cannot send a friend request to yourself")
		}
		friends, err := areFriends(ctx, tx, fromID, toID)
		if err != nil {
			return err
		}
		if friends {
			return conflict("You are already friends with @" + toHandle + ".")
		}
		// The pending-pair unique index makes a duplicate either way, even a concurrent one, a conflict.
		fr, err = scanFriendRequest(tx.QueryRow(ctx, `WITH r AS (
				INSERT INTO friend_requests (from_user, to_user) VALUES ($1, $2) RETURNING *)
			SELECT `+friendRequestColumns+` FROM r
			JOIN users f ON f.id = r.from_user JOIN users t ON t.id = r.to_user`, fromID, toID))
		if storage.IsUniqueViolation(err, "friend_requests_one_pending_per_pair") {
			return conflict("A friend request between you two is already waiting for an answer.")
		}
		if err != nil {
			return fmt.Errorf("auth: insert friend request: %w", err)
		}
		return storage.InsertNotification(ctx, tx, storage.Notification{
			UserID:      toID,
			Kind:        "friend_request",
			Title:       "Friend request from @" + fr.From.Handle,
			Body:        fr.From.DisplayName + " wants to be your friend.",
			SubjectType: "friend_request",
			SubjectID:   fr.ID,
		})
	})
	if err != nil {
		return friendRequest{}, err
	}
	return fr, nil
}

func (s *Service) listFriendRequests(ctx context.Context, userID, direction string, limit int, cursor string) ([]friendRequest, error) {
	var column string
	switch direction {
	case "incoming":
		column = "r.to_user"
	case "outgoing":
		column = "r.from_user"
	default:
		return nil, invalid("direction", "must be incoming or outgoing")
	}
	after, err := cursorArg(cursor)
	if err != nil {
		return nil, err
	}
	// column is one of two constants above, never client text.
	rows, err := s.pool.Query(ctx, `SELECT `+friendRequestColumns+` FROM friend_requests r
		JOIN users f ON f.id = r.from_user JOIN users t ON t.id = r.to_user
		WHERE `+column+` = $1 AND r.status = 'pending' AND ($2::uuid IS NULL OR r.id < $2)
		ORDER BY r.id DESC LIMIT $3`, userID, after, limit+1)
	if err != nil {
		return nil, fmt.Errorf("auth: list friend requests: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (friendRequest, error) { return scanFriendRequest(r) })
	if err != nil {
		return nil, fmt.Errorf("auth: list friend requests: %w", err)
	}
	return out, nil
}

// Only the recipient may respond; anyone else gets errNotFound.
func (s *Service) respondFriendRequest(ctx context.Context, userID, requestID string, accept bool) (friendRequest, error) {
	if !isUUID(requestID) {
		return friendRequest{}, errNotFound
	}
	status := "declined"
	if accept {
		status = "accepted"
	}
	var fr friendRequest
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var current string
		err := tx.QueryRow(ctx, `SELECT status FROM friend_requests WHERE id = $1 AND to_user = $2 FOR UPDATE`,
			requestID, userID).Scan(&current)
		if errors.Is(err, pgx.ErrNoRows) {
			return errNotFound
		}
		if err != nil {
			return fmt.Errorf("auth: find friend request: %w", err)
		}
		if current != "pending" {
			return conflict("You already answered this friend request.")
		}
		fr, err = scanFriendRequest(tx.QueryRow(ctx, `WITH r AS (
				UPDATE friend_requests SET status = $2, responded_at = now() WHERE id = $1 RETURNING *)
			SELECT `+friendRequestColumns+` FROM r
			JOIN users f ON f.id = r.from_user JOIN users t ON t.id = r.to_user`, requestID, status))
		if err != nil {
			return fmt.Errorf("auth: update friend request: %w", err)
		}
		if !accept {
			return nil
		}
		_, err = tx.Exec(ctx, `INSERT INTO friendships (user_a, user_b)
			VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid)) ON CONFLICT DO NOTHING`,
			fr.From.ID, fr.To.ID)
		if err != nil {
			return fmt.Errorf("auth: insert friendship: %w", err)
		}
		return storage.InsertNotification(ctx, tx, storage.Notification{
			UserID:      fr.From.ID,
			Kind:        "friend_request_accepted",
			Title:       "@" + fr.To.Handle + " accepted your friend request",
			Body:        fr.To.DisplayName + " is now your friend.",
			SubjectType: "friend_request",
			SubjectID:   fr.ID,
		})
	})
	if err != nil {
		return friendRequest{}, err
	}
	return fr, nil
}

func (s *Service) listFriends(ctx context.Context, userID string, limit int, cursor string) ([]friend, error) {
	after, err := cursorArg(cursor)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `WITH f AS (
			SELECT CASE WHEN user_a = $1 THEN user_b ELSE user_a END AS friend_id, created_at
			FROM friendships WHERE user_a = $1 OR user_b = $1)
		SELECT u.id, u.handle, u.display_name, f.created_at,
			COALESCE((SELECT sum(CASE WHEN l.creditor_id = $1 THEN l.amount_nano ELSE -l.amount_nano END)
				FROM ledger_entries l
				WHERE (l.debtor_id = u.id AND l.creditor_id = $1)
				   OR (l.debtor_id = $1 AND l.creditor_id = u.id)), 0)::bigint
		FROM f JOIN users u ON u.id = f.friend_id
		WHERE $2::uuid IS NULL OR f.friend_id < $2
		ORDER BY f.friend_id DESC LIMIT $3`, userID, after, limit+1)
	if err != nil {
		return nil, listFriendsErr(err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (friend, error) {
		var f friend
		var net int64
		err := r.Scan(&f.User.ID, &f.User.Handle, &f.User.DisplayName, &f.Since, &net)
		f.Net = accounting.FromNanos(net)
		return f, err
	})
	if err != nil {
		return nil, listFriendsErr(err)
	}
	return out, nil
}

func listFriendsErr(err error) error {
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok && pgErr.Code == "22003" {
		err = accounting.ErrOverflow
	}
	return fmt.Errorf("auth: list friends: %w", err)
}

func (s *Service) removeFriend(ctx context.Context, userID, otherID string) error {
	if !isUUID(otherID) {
		return errNotFound
	}
	return storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM friendships
			WHERE user_a = least($1::uuid, $2::uuid) AND user_b = greatest($1::uuid, $2::uuid)`, userID, otherID)
		if err != nil {
			return fmt.Errorf("auth: delete friendship: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return errNotFound
		}
		if err := s.revoker.RevokeDirectShares(ctx, tx, userID, otherID); err != nil {
			return fmt.Errorf("auth: revoke direct shares: %w", err)
		}
		return nil
	})
}
