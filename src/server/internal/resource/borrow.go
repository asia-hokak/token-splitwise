package resource

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

// $1 is the user, $2 an optional group filter.
const visibleProvider = `p.deleted_at IS NULL AND p.owner_id <> $1 AND (
	($2::uuid IS NULL AND p.visibility = 'friends' AND EXISTS (SELECT 1 FROM friendships f
		WHERE f.user_a = least(p.owner_id, $1::uuid) AND f.user_b = greatest(p.owner_id, $1::uuid)))
	OR (p.visibility = 'groups' AND EXISTS (SELECT 1 FROM provider_visible_groups v
		JOIN group_members gm ON gm.group_id = v.group_id AND gm.user_id = $1
		WHERE v.provider_id = p.id AND ($2::uuid IS NULL OR v.group_id = $2)))
	OR EXISTS (SELECT 1 FROM shares cs WHERE cs.provider_id = p.id AND ` + coveringShare + `))`

const coveringShare = `cs.status NOT IN ('revoked', 'expired') AND (
	($2::uuid IS NULL AND cs.grantee_user_id = $1)
	OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = cs.grantee_group_id AND gm.user_id = $1
		AND ($2::uuid IS NULL OR cs.grantee_group_id = $2)))`

type borrowable struct {
	Provider         providerRef
	Models           []string
	Owner            api.UserRef
	Via              granteeRef
	Usable           bool
	Share            *share
	Remaining        *accounting.Money
	PendingRequestID string
}

// A scheduled share whose period has begun is usable before the sweeper flips it.
func usableNow(sh share, friends bool, now time.Time) bool {
	return (sh.Status == statusActive || sh.Status == statusScheduled) && sh.ApprovalMode == approvalAuto &&
		!now.Before(*sh.Terms.StartsAt) && now.Before(sh.Terms.EndsAt) &&
		(sh.Grantee.Type == granteeTypeGroup || friends)
}

func (s *Service) borrow(ctx context.Context, userID, groupID string, limit int, cursor string) ([]borrowable, error) {
	var group any
	var groupVia granteeRef
	if groupID != "" {
		if !isID(groupID) {
			return nil, &validationError{Fields: map[string]string{"group_id": "must be a group id"}}
		}
		group = groupID
		groupVia = granteeRef{Type: granteeTypeGroup, ID: groupID}
		err := s.pool.QueryRow(ctx, `SELECT g.name FROM groups g JOIN group_members gm ON gm.group_id = g.id
			WHERE g.id = $1 AND gm.user_id = $2`, groupID, userID).Scan(&groupVia.DisplayName)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		if err != nil {
			return nil, fmt.Errorf("resource: borrow group: %w", err)
		}
	}
	after, err := api.CursorArg(cursor)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT p.id::text, p.kind, p.display_name, o.id::text, o.handle, o.display_name,
			ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id ORDER BY m.model),
			EXISTS (SELECT 1 FROM friendships f
				WHERE f.user_a = least(p.owner_id, $1::uuid) AND f.user_b = greatest(p.owner_id, $1::uuid)),
			p.visibility = 'friends', COALESCE(vg.id::text, ''), COALESCE(vg.name, '')
		FROM providers p JOIN users o ON o.id = p.owner_id
		LEFT JOIN LATERAL (SELECT g.id, g.name FROM provider_visible_groups v
			JOIN group_members gm ON gm.group_id = v.group_id AND gm.user_id = $1
			JOIN groups g ON g.id = v.group_id
			WHERE v.provider_id = p.id AND p.visibility = 'groups'
			ORDER BY g.id LIMIT 1) vg ON true
		WHERE `+visibleProvider+` AND ($3::uuid IS NULL OR p.id < $3::uuid)
		ORDER BY p.id DESC LIMIT $4`, userID, group, after, limit+1)
	if err != nil {
		return nil, fmt.Errorf("resource: borrow: %w", err)
	}
	type row struct {
		b                         borrowable
		friends, visibleToFriends bool
		via                       granteeRef
	}
	items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var it row
		err := r.Scan(&it.b.Provider.ID, &it.b.Provider.Kind, &it.b.Provider.DisplayName,
			&it.b.Owner.ID, &it.b.Owner.Handle, &it.b.Owner.DisplayName, &it.b.Models, &it.friends,
			&it.visibleToFriends, &it.via.ID, &it.via.DisplayName)
		it.via.Type = granteeTypeGroup
		return it, err
	})
	if err != nil {
		return nil, fmt.Errorf("resource: borrow: %w", err)
	}
	if len(items) == 0 {
		return nil, nil
	}
	ids := make([]string, len(items))
	for i, it := range items {
		ids[i] = it.b.Provider.ID
	}

	shares, err := s.coveringShares(ctx, userID, group, ids)
	if err != nil {
		return nil, err
	}
	pending, err := s.pendingRequests(ctx, userID, group, ids)
	if err != nil {
		return nil, err
	}

	now := s.clock()
	out := make([]borrowable, len(items))
	for i, it := range items {
		b := it.b
		for _, sh := range shares[b.Provider.ID] {
			usable := usableNow(sh, it.friends, now)
			if b.Share == nil || usable && !b.Usable {
				b.Share, b.Usable = &sh, usable
			}
		}
		friendship := granteeRef{Type: granteeTypeUser, ID: b.Owner.ID, DisplayName: b.Owner.DisplayName}
		switch {
		case groupID != "":
			b.Via = groupVia
		case b.Share != nil && b.Share.Grantee.Type == granteeTypeGroup:
			b.Via = b.Share.Grantee
		case b.Share != nil || it.friends && it.visibleToFriends:
			b.Via = friendship
		default:
			b.Via = it.via
		}
		if b.Share != nil {
			if left, ok := b.Share.remaining(); ok {
				b.Remaining = &left
			}
		}
		b.PendingRequestID = pending[b.Provider.ID]
		out[i] = b
	}
	return out, nil
}

func (s *Service) coveringShares(ctx context.Context, userID string, group any, providerIDs []string) (map[string][]share, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+shareColumns+shareFrom+`
		JOIN shares cs ON cs.id = s.id
		WHERE s.provider_id = ANY($3::uuid[]) AND `+coveringShare+` ORDER BY s.id DESC`, userID, group, providerIDs)
	if err != nil {
		return nil, fmt.Errorf("resource: covering shares: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (share, error) { return scanShare(r) })
	if err != nil {
		return nil, fmt.Errorf("resource: covering shares: %w", err)
	}
	out := make(map[string][]share)
	for _, sh := range list {
		out[sh.Provider.ID] = append(out[sh.Provider.ID], sh)
	}
	return out, nil
}

func (s *Service) pendingRequests(ctx context.Context, userID string, group any, providerIDs []string) (map[string]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT ON (provider_id) provider_id::text, id::text FROM share_requests
		WHERE requester_id = $1 AND status IN ('pending', 'countered') AND provider_id = ANY($3::uuid[])
			AND ($2::uuid IS NULL OR group_id = $2)
		ORDER BY provider_id, group_id IS NOT NULL, id DESC`, userID, group, providerIDs)
	if err != nil {
		return nil, fmt.Errorf("resource: pending requests: %w", err)
	}
	out := make(map[string]string)
	var providerID, requestID string
	_, err = pgx.ForEachRow(rows, []any{&providerID, &requestID}, func() error {
		out[providerID] = requestID
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("resource: pending requests: %w", err)
	}
	return out, nil
}
