package auth

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const (
	roleOwner  = "owner"
	roleAdmin  = "admin"
	roleMember = "member"
)

type group struct {
	ID          string
	Name        string
	Description string
	MemberCount int
	MyRole      string
	CreatedAt   time.Time
}

type groupMember struct {
	User     userRef
	Role     string
	JoinedAt time.Time
}

func MemberRole(ctx context.Context, q storage.Querier, groupID, userID string) (role string, ok bool, err error) {
	return memberRole(ctx, q, groupID, userID, "")
}

// lock ("FOR SHARE"/"FOR UPDATE", never client text) holds the row until commit so a
// concurrent removal cannot invalidate a permission check.
func memberRole(ctx context.Context, q storage.Querier, groupID, userID, lock string) (string, bool, error) {
	var role string
	err := q.QueryRow(ctx, `SELECT role FROM group_members WHERE group_id = $1 AND user_id = $2 `+lock,
		groupID, userID).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("auth: member role: %w", err)
	}
	return role, true, nil
}

func actorRole(ctx context.Context, tx pgx.Tx, groupID, actorID string) (string, error) {
	role, ok, err := memberRole(ctx, tx, groupID, actorID, "FOR SHARE")
	if err != nil {
		return "", err
	}
	if !ok {
		return "", errNotFound
	}
	return role, nil
}

func checkGroupFields(name string, description *string) error {
	if err := checkText("name", name, 64); err != nil {
		return err
	}
	if description != nil && *description != "" {
		if err := checkText("description", *description, 500); err != nil {
			return err
		}
	}
	return nil
}

const groupSelect = `SELECT g.id, g.name, g.description,
		(SELECT count(*) FROM group_members c WHERE c.group_id = g.id), m.role, g.created_at
	FROM groups g JOIN group_members m ON m.group_id = g.id AND m.user_id = $1 `

func scanGroup(row pgx.Row) (group, error) {
	var g group
	err := row.Scan(&g.ID, &g.Name, &g.Description, &g.MemberCount, &g.MyRole, &g.CreatedAt)
	return g, err
}

func getGroup(ctx context.Context, q storage.Querier, userID, groupID string) (group, error) {
	g, err := scanGroup(q.QueryRow(ctx, groupSelect+`WHERE g.id = $2`, userID, groupID))
	if errors.Is(err, pgx.ErrNoRows) {
		return group{}, errNotFound
	}
	if err != nil {
		return group{}, fmt.Errorf("auth: get group: %w", err)
	}
	return g, nil
}

func (s *Service) createGroup(ctx context.Context, userID, name string, description *string) (group, error) {
	if err := checkGroupFields(name, description); err != nil {
		return group{}, err
	}
	desc := ""
	if description != nil {
		desc = *description
	}
	var g group
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var id string
		if err := tx.QueryRow(ctx, `INSERT INTO groups (name, description) VALUES ($1, $2) RETURNING id`,
			name, desc).Scan(&id); err != nil {
			return fmt.Errorf("auth: insert group: %w", err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'owner')`,
			id, userID); err != nil {
			return fmt.Errorf("auth: insert owner: %w", err)
		}
		var err error
		g, err = getGroup(ctx, tx, userID, id)
		return err
	})
	if err != nil {
		return group{}, err
	}
	return g, nil
}

func (s *Service) listGroups(ctx context.Context, userID string, limit int, cursor string) ([]group, error) {
	after, err := cursorArg(cursor)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, groupSelect+`WHERE $2::uuid IS NULL OR g.id < $2
		ORDER BY g.id DESC LIMIT $3`, userID, after, limit+1)
	if err != nil {
		return nil, fmt.Errorf("auth: list groups: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (group, error) { return scanGroup(r) })
	if err != nil {
		return nil, fmt.Errorf("auth: list groups: %w", err)
	}
	return out, nil
}

func (s *Service) getGroup(ctx context.Context, userID, groupID string) (group, error) {
	if !isUUID(groupID) {
		return group{}, errNotFound
	}
	return getGroup(ctx, s.pool, userID, groupID)
}

// A nil description leaves it unchanged.
func (s *Service) updateGroup(ctx context.Context, actorID, groupID, name string, description *string) (group, error) {
	if !isUUID(groupID) {
		return group{}, errNotFound
	}
	if err := checkGroupFields(name, description); err != nil {
		return group{}, err
	}
	var g group
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		role, err := actorRole(ctx, tx, groupID, actorID)
		if err != nil {
			return err
		}
		if role == roleMember {
			return errForbidden
		}
		if _, err := tx.Exec(ctx, `UPDATE groups SET name = $2, description = COALESCE($3, description) WHERE id = $1`,
			groupID, name, description); err != nil {
			return fmt.Errorf("auth: update group: %w", err)
		}
		g, err = getGroup(ctx, tx, actorID, groupID)
		return err
	})
	if err != nil {
		return group{}, err
	}
	return g, nil
}

func (s *Service) listMembers(ctx context.Context, userID, groupID string, limit int, cursor string) ([]groupMember, error) {
	if !isUUID(groupID) {
		return nil, errNotFound
	}
	after, err := cursorArg(cursor)
	if err != nil {
		return nil, err
	}
	// Membership is checked in the same statement, not fetched and compared.
	rows, err := s.pool.Query(ctx, `SELECT u.id, u.handle, u.display_name, m.role, m.joined_at
		FROM group_members m JOIN users u ON u.id = m.user_id
		WHERE m.group_id = $1
		  AND EXISTS (SELECT 1 FROM group_members me WHERE me.group_id = $1 AND me.user_id = $2)
		  AND ($3::uuid IS NULL OR m.user_id < $3)
		ORDER BY m.user_id DESC LIMIT $4`, groupID, userID, after, limit+1)
	if err != nil {
		return nil, fmt.Errorf("auth: list members: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (groupMember, error) {
		var m groupMember
		err := r.Scan(&m.User.ID, &m.User.Handle, &m.User.DisplayName, &m.Role, &m.JoinedAt)
		return m, err
	})
	if err != nil {
		return nil, fmt.Errorf("auth: list members: %w", err)
	}
	// A member always sees themselves, so only a later page can be empty for a member.
	if len(out) == 0 && after == nil {
		return nil, errNotFound
	}
	if len(out) == 0 {
		if _, ok, err := MemberRole(ctx, s.pool, groupID, userID); err != nil {
			return nil, err
		} else if !ok {
			return nil, errNotFound
		}
	}
	return out, nil
}

func (s *Service) addMember(ctx context.Context, actorID, groupID, userID string) (groupMember, error) {
	if !isUUID(groupID) {
		return groupMember{}, errNotFound
	}
	if !isUUID(userID) {
		return groupMember{}, invalid("user_id", "must be a user id")
	}
	var m groupMember
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		role, err := actorRole(ctx, tx, groupID, actorID)
		if err != nil {
			return err
		}
		if role == roleMember {
			return errForbidden
		}
		friends, err := areFriends(ctx, tx, actorID, userID)
		if err != nil {
			return err
		}
		if !friends {
			return errNotFound
		}
		err = tx.QueryRow(ctx, `WITH m AS (
				INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'member')
				ON CONFLICT DO NOTHING RETURNING user_id, role, joined_at)
			SELECT u.id, u.handle, u.display_name, m.role, m.joined_at FROM m JOIN users u ON u.id = m.user_id`,
			groupID, userID,
		).Scan(&m.User.ID, &m.User.Handle, &m.User.DisplayName, &m.Role, &m.JoinedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return conflict("This person is already in the group.")
		}
		if err != nil {
			return fmt.Errorf("auth: insert member: %w", err)
		}
		return nil
	})
	if err != nil {
		return groupMember{}, err
	}
	return m, nil
}

func (s *Service) removeMember(ctx context.Context, actorID, groupID, userID string) error {
	if !isUUID(groupID) || !isUUID(userID) {
		return errNotFound
	}
	return storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		actor, err := actorRole(ctx, tx, groupID, actorID)
		if err != nil {
			return err
		}
		target, ok, err := memberRole(ctx, tx, groupID, userID, "FOR UPDATE")
		if err != nil {
			return err
		}
		if !ok {
			return errNotFound
		}
		if userID == actorID && actor == roleOwner {
			return conflict("You own this group, so you cannot leave it.") // the contract has no ownership transfer
		}
		if userID != actorID && actor != roleOwner && (actor != roleAdmin || target != roleMember) {
			return errForbidden
		}
		if _, err := tx.Exec(ctx, `DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`,
			groupID, userID); err != nil {
			return fmt.Errorf("auth: delete member: %w", err)
		}
		if err := s.revoker.RevokeGroupShares(ctx, tx, groupID, userID); err != nil {
			return fmt.Errorf("auth: revoke group shares: %w", err)
		}
		return nil
	})
}
