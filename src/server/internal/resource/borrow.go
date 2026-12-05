package resource

import (
	"context"
	"errors"
	"fmt"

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

// $5 is now. A scheduled share whose period has begun is usable before the sweeper flips it.
const usableShare = `cs.status IN ('active', 'scheduled') AND cs.approval_mode = 'auto'
	AND cs.starts_at <= $5 AND $5 < cs.ends_at AND (cs.grantee_group_id IS NOT NULL OR v.friends)`

// member, covering and visible restate visibleProvider and coveringShare as branches the indexes can serve;
// change them together. The page is cut before the per-row joins so those run for $4 rows only.
// Only a provider the caller sees is a provider cursor; any other id pages as a share cursor, whatever
// membership changed since, so the page reveals nothing about ids the caller cannot see.
const borrowSQL = `WITH member AS (
		SELECT gm.group_id FROM group_members gm WHERE gm.user_id = $1 AND ($2::uuid IS NULL OR gm.group_id = $2)
	), covering AS (
		SELECT cs.id, cs.provider_id, cs.grantee_group_id, cs.status, cs.approval_mode, cs.starts_at, cs.ends_at
		FROM shares cs WHERE $2::uuid IS NULL AND cs.grantee_user_id = $1 AND cs.status NOT IN ('revoked', 'expired')
		UNION ALL
		SELECT cs.id, cs.provider_id, cs.grantee_group_id, cs.status, cs.approval_mode, cs.starts_at, cs.ends_at
		FROM member m JOIN shares cs ON cs.grantee_group_id = m.group_id WHERE cs.status NOT IN ('revoked', 'expired')
	), friend AS (
		SELECT CASE WHEN f.user_a = $1::uuid THEN f.user_b ELSE f.user_a END AS id FROM friendships f
		WHERE f.user_a = $1 OR f.user_b = $1
	), visible AS (
		SELECT p.id, p.owner_id IN (SELECT id FROM friend) AS friends
		FROM providers p WHERE p.deleted_at IS NULL AND p.owner_id <> $1 AND p.id IN (
			SELECT fp.id FROM friend JOIN providers fp ON fp.owner_id = friend.id
			WHERE $2::uuid IS NULL AND fp.visibility = 'friends'
			UNION ALL
			SELECT gp.id FROM member m JOIN provider_visible_groups v ON v.group_id = m.group_id
				JOIN providers gp ON gp.id = v.provider_id WHERE gp.visibility = 'groups'
			UNION ALL
			SELECT provider_id FROM covering)
	), usable AS (
		SELECT cs.provider_id, cs.id, v.friends FROM covering cs JOIN visible v ON v.id = cs.provider_id
		WHERE ` + usableShare + `
	), latest AS (
		SELECT DISTINCT ON (provider_id) provider_id, id FROM covering ORDER BY provider_id, id DESC
	), item AS (
		SELECT provider_id, id AS key, id AS share_id, true AS usable, friends FROM usable
		UNION ALL
		SELECT v.id, v.id, l.id, false, v.friends FROM visible v LEFT JOIN latest l ON l.provider_id = v.id
		WHERE NOT EXISTS (SELECT 1 FROM usable u WHERE u.provider_id = v.id)
	), page AS (
		SELECT * FROM item i WHERE $3::uuid IS NULL OR CASE WHEN EXISTS (SELECT 1 FROM visible cv WHERE cv.id = $3)
			THEN NOT i.usable AND i.key < $3 ELSE i.key < $3 OR NOT i.usable END
		ORDER BY i.usable DESC, i.key DESC LIMIT $4
	)
	SELECT p.id::text, p.kind, p.display_name, o.id::text, o.handle, o.display_name,
		ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id ORDER BY m.model),
		i.friends, p.visibility = 'friends', COALESCE(vg.id::text, ''), COALESCE(vg.name, ''),
		i.usable, COALESCE(i.share_id::text, '')
	FROM page i JOIN providers p ON p.id = i.provider_id JOIN users o ON o.id = p.owner_id
	LEFT JOIN LATERAL (SELECT g.id, g.name FROM provider_visible_groups vgs
		JOIN group_members gm ON gm.group_id = vgs.group_id AND gm.user_id = $1
		JOIN groups g ON g.id = vgs.group_id
		WHERE vgs.provider_id = p.id AND p.visibility = 'groups'
		ORDER BY g.id LIMIT 1) vg ON true
	ORDER BY i.usable DESC, i.key DESC`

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
	rows, err := s.pool.Query(ctx, borrowSQL, userID, group, after, limit+1, s.clock())
	if err != nil {
		return nil, fmt.Errorf("resource: borrow: %w", err)
	}
	type row struct {
		b                         borrowable
		friends, visibleToFriends bool
		via                       granteeRef
		shareID                   string
	}
	items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var it row
		err := r.Scan(&it.b.Provider.ID, &it.b.Provider.Kind, &it.b.Provider.DisplayName,
			&it.b.Owner.ID, &it.b.Owner.Handle, &it.b.Owner.DisplayName, &it.b.Models, &it.friends,
			&it.visibleToFriends, &it.via.ID, &it.via.DisplayName, &it.b.Usable, &it.shareID)
		it.via.Type = granteeTypeGroup
		return it, err
	})
	if err != nil {
		return nil, fmt.Errorf("resource: borrow: %w", err)
	}
	if len(items) == 0 {
		return nil, nil
	}
	providerIDs := make([]string, 0, len(items))
	shareIDs := make([]string, 0, len(items))
	for _, it := range items {
		providerIDs = append(providerIDs, it.b.Provider.ID)
		if it.shareID != "" {
			shareIDs = append(shareIDs, it.shareID)
		}
	}

	shares, err := s.sharesByID(ctx, shareIDs)
	if err != nil {
		return nil, err
	}
	pending, err := s.pendingRequests(ctx, userID, group, providerIDs)
	if err != nil {
		return nil, err
	}

	out := make([]borrowable, len(items))
	for i, it := range items {
		b := it.b
		if sh, ok := shares[it.shareID]; ok {
			b.Share = &sh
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

func (s *Service) sharesByID(ctx context.Context, ids []string) (map[string]share, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+shareColumns+shareFrom+` WHERE s.id = ANY($1::uuid[])`, ids)
	if err != nil {
		return nil, fmt.Errorf("resource: borrow shares: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (share, error) { return scanShare(r) })
	if err != nil {
		return nil, fmt.Errorf("resource: borrow shares: %w", err)
	}
	out := make(map[string]share, len(list))
	for _, sh := range list {
		out[sh.ID] = sh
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
