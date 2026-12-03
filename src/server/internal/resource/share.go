package resource

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const (
	StatusScheduled = "scheduled"
	StatusActive    = "active"
	StatusPaused    = "paused"
	StatusExpired   = "expired"
	StatusRevoked   = "revoked"
	StatusExhausted = "exhausted"

	ApprovalAuto = "auto"
	ApprovalAsk  = "ask"

	GranteeUser  = "user"
	GranteeGroup = "group"

	maxRequestLimit = 1_000_000_000
	maxOutputTokens = 1_000_000
)

type ShareTerms struct {
	StartsAt        *time.Time // nil in a request means when the share is created
	EndsAt          time.Time
	USDLimit        *accounting.Money
	RequestLimit    *int
	MaxOutputTokens *int
	Models          []string
}

type Grantee struct {
	Type        string
	ID          string
	DisplayName string
}

type ProviderRef struct {
	ID, Kind, DisplayName string
}

type Share struct {
	ID           string
	Provider     ProviderRef
	Lender       UserRef
	Grantee      Grantee
	Status       string
	ApprovalMode string
	Terms        ShareTerms
	Spent        accounting.Money
	Reserved     accounting.Money
	RequestsUsed int
	CreatedAt    time.Time
}

// Remaining is never negative; ok is false when the share has no USD cap.
func (sh Share) Remaining() (remaining accounting.Money, ok bool) {
	if sh.Terms.USDLimit == nil {
		return accounting.Money{}, false
	}
	left, err := sh.Terms.USDLimit.Sub(sh.Spent)
	if err == nil {
		left, err = left.Sub(sh.Reserved)
	}
	// The limit is positive, so overflow can only mean far below zero.
	if err != nil || left.Nanos() < 0 {
		return accounting.Money{}, true
	}
	return left, true
}

type ShareCreate struct {
	ProviderID   string
	Grantee      Grantee
	ApprovalMode string
	Terms        ShareTerms
}

// ShareUpdate: Set* with a nil value removes that limit.
type ShareUpdate struct {
	EndsAt             *time.Time
	SetUSDLimit        bool
	USDLimit           *accounting.Money
	SetRequestLimit    bool
	RequestLimit       *int
	SetMaxOutputTokens bool
	MaxOutputTokens    *int
	Models             []string // nil = unchanged
	ApprovalMode       *string
}

const shareColumns = `s.id::text, s.provider_id::text, p.kind, p.display_name, s.lender_id::text, lu.handle, lu.display_name,
	COALESCE(s.grantee_user_id::text, ''), COALESCE(s.grantee_group_id::text, ''), COALESCE(gu.display_name, g.name),
	s.status, s.approval_mode, s.starts_at, s.ends_at, s.usd_limit_nano, s.request_limit, s.max_output_tokens,
	s.spent_nano, s.reserved_nano, s.requests_used, s.created_at,
	ARRAY(SELECT sm.model FROM share_models sm WHERE sm.share_id = s.id ORDER BY sm.model)`

const shareFrom = ` FROM shares s JOIN providers p ON p.id = s.provider_id JOIN users lu ON lu.id = s.lender_id
	LEFT JOIN users gu ON gu.id = s.grantee_user_id LEFT JOIN groups g ON g.id = s.grantee_group_id `

func scanShare(row pgx.Row) (Share, error) {
	var (
		sh                 Share
		granteeUser, group string
		startsAt           time.Time
		usdLimit           *int64
		spent, reserved    int64
	)
	err := row.Scan(&sh.ID, &sh.Provider.ID, &sh.Provider.Kind, &sh.Provider.DisplayName,
		&sh.Lender.ID, &sh.Lender.Handle, &sh.Lender.DisplayName,
		&granteeUser, &group, &sh.Grantee.DisplayName,
		&sh.Status, &sh.ApprovalMode, &startsAt, &sh.Terms.EndsAt, &usdLimit, &sh.Terms.RequestLimit,
		&sh.Terms.MaxOutputTokens, &spent, &reserved, &sh.RequestsUsed, &sh.CreatedAt, &sh.Terms.Models)
	if err != nil {
		return Share{}, err
	}
	sh.Grantee.Type, sh.Grantee.ID = GranteeUser, granteeUser
	if group != "" {
		sh.Grantee.Type, sh.Grantee.ID = GranteeGroup, group
	}
	sh.Terms.StartsAt = &startsAt
	if usdLimit != nil {
		m := accounting.FromNanos(*usdLimit)
		sh.Terms.USDLimit = &m
	}
	sh.Spent, sh.Reserved = accounting.FromNanos(spent), accounting.FromNanos(reserved)
	return sh, nil
}

func isTerminal(status string) bool { return status == StatusRevoked || status == StatusExpired }

func stoppedShare(status string) error {
	if status == StatusRevoked {
		return conflict("This share was revoked.")
	}
	return conflict("This share has expired.")
}

// Order matters: terminal never changes, the period's end beats a pause, a pause beats exhaustion.
func statusFor(current string, startsAt, endsAt time.Time, limitsUsedUp bool, now time.Time) string {
	switch {
	case isTerminal(current):
		return current
	case !now.Before(endsAt):
		return StatusExpired
	case current == StatusPaused:
		return StatusPaused
	case limitsUsedUp:
		return StatusExhausted
	case now.Before(startsAt):
		return StatusScheduled
	default:
		return StatusActive
	}
}

func limitsUsedUp(usdLimit *accounting.Money, requestLimit *int, spent int64, requestsUsed int) bool {
	return usdLimit != nil && spent >= usdLimit.Nanos() || requestLimit != nil && requestsUsed >= *requestLimit
}

func checkTerms(f fieldErrors, t ShareTerms, now time.Time) time.Time {
	starts := now
	if t.StartsAt != nil {
		starts = t.StartsAt.UTC().Truncate(time.Microsecond)
	}
	if !t.EndsAt.After(starts) {
		f.add("ends_at", "must be after starts_at")
	} else if !t.EndsAt.After(now) {
		f.add("ends_at", "must be in the future")
	}
	checkLimits(f, t.USDLimit, t.RequestLimit, t.MaxOutputTokens)
	checkModels(f, t.Models)
	return starts
}

func checkLimits(f fieldErrors, usd *accounting.Money, requests, maxOutput *int) {
	if usd != nil && usd.Nanos() <= 0 {
		f.add("usd_limit", "must be greater than zero")
	}
	if requests != nil && (*requests < 1 || *requests > maxRequestLimit) {
		f.add("request_limit", fmt.Sprintf("must be from 1 to %d", maxRequestLimit))
	}
	if maxOutput != nil && (*maxOutput < 1 || *maxOutput > maxOutputTokens) {
		f.add("max_output_tokens", fmt.Sprintf("must be from 1 to %d", maxOutputTokens))
	}
}

func checkModelSubset(f fieldErrors, models, providerModels []string) {
	for _, m := range models {
		if !slices.Contains(providerModels, m) {
			f.add("models", "must be models of the provider")
			return
		}
	}
}

// FOR SHARE keeps the provider from being deleted until the caller's transaction ends.
func liveProviderModels(ctx context.Context, tx pgx.Tx, providerID, ownerID string) ([]string, error) {
	var models []string
	err := tx.QueryRow(ctx, `SELECT ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id)
		FROM providers p WHERE p.id = $1 AND p.owner_id = $2 AND p.deleted_at IS NULL FOR SHARE`,
		providerID, ownerID).Scan(&models)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("resource: lock provider: %w", err)
	}
	return models, nil
}

func nanosOrNil(m *accounting.Money) *int64 {
	if m == nil {
		return nil
	}
	n := m.Nanos()
	return &n
}

func insertShare(ctx context.Context, tx pgx.Tx, providerID, lenderID string, grantee Grantee, mode string,
	t ShareTerms, starts, now time.Time) (string, error) {
	var granteeUser, granteeGroup *string
	if grantee.Type == GranteeGroup {
		granteeGroup = &grantee.ID
	} else {
		granteeUser = &grantee.ID
	}
	var id string
	err := tx.QueryRow(ctx, `INSERT INTO shares (provider_id, lender_id, grantee_user_id, grantee_group_id,
			approval_mode, status, starts_at, ends_at, usd_limit_nano, request_limit, max_output_tokens,
			created_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12) RETURNING id::text`,
		providerID, lenderID, granteeUser, granteeGroup, mode, statusFor(StatusActive, starts, t.EndsAt, false, now),
		starts, t.EndsAt, nanosOrNil(t.USDLimit), t.RequestLimit, t.MaxOutputTokens, now).Scan(&id)
	if err != nil {
		return "", fmt.Errorf("resource: insert share: %w", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO share_models (share_id, model) SELECT $1, unnest($2::text[])`,
		id, t.Models); err != nil {
		return "", fmt.Errorf("resource: insert share models: %w", err)
	}
	g := shareParties{id: id, lender: lenderID}
	if granteeGroup != nil {
		g.group = *granteeGroup
	} else {
		g.user = *granteeUser
	}
	return id, notifyGrantees(ctx, tx, g, "share_created", "New share", "A provider was shared with you.")
}

func (s *Service) CreateShare(ctx context.Context, lenderID string, in ShareCreate) (Share, error) {
	if !isID(in.ProviderID) {
		return Share{}, ErrNotFound
	}
	f := fieldErrors{}
	if in.ApprovalMode != ApprovalAuto && in.ApprovalMode != ApprovalAsk {
		f.add("approval_mode", "must be auto or ask")
	}
	if in.Grantee.Type != GranteeUser && in.Grantee.Type != GranteeGroup {
		f.add("grantee.type", "must be user or group")
	} else if !isID(in.Grantee.ID) {
		f.add("grantee.id", "must be an id")
	}
	now := s.clock()
	starts := checkTerms(f, in.Terms, now)
	if err := f.err(); err != nil {
		return Share{}, err
	}

	var id string
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		models, err := liveProviderModels(ctx, tx, in.ProviderID, lenderID)
		if err != nil {
			return err
		}
		if in.Grantee.Type == GranteeUser {
			ok, err := areFriends(ctx, tx, lenderID, in.Grantee.ID)
			if err != nil {
				return err
			}
			if !ok {
				return ErrForbidden // also for unknown users, so handles cannot be probed
			}
		} else {
			ok, err := isMember(ctx, tx, in.Grantee.ID, lenderID)
			if err != nil {
				return err
			}
			if !ok {
				return ErrNotFound
			}
		}
		checkModelSubset(f, in.Terms.Models, models)
		if err := f.err(); err != nil {
			return err
		}
		id, err = insertShare(ctx, tx, in.ProviderID, lenderID, in.Grantee, in.ApprovalMode, in.Terms, starts, now)
		return err
	})
	if err != nil {
		return Share{}, err
	}
	return s.GetShare(ctx, lenderID, id)
}

func (s *Service) GetShare(ctx context.Context, userID, id string) (Share, error) {
	if !isID(id) {
		return Share{}, ErrNotFound
	}
	sh, err := scanShare(s.pool.QueryRow(ctx, `SELECT `+shareColumns+shareFrom+`
		WHERE s.id = $1 AND (s.lender_id = $2 OR s.grantee_user_id = $2 OR EXISTS (
			SELECT 1 FROM group_members gm WHERE gm.group_id = s.grantee_group_id AND gm.user_id = $2))`, id, userID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Share{}, ErrNotFound
	}
	if err != nil {
		return Share{}, fmt.Errorf("resource: get share: %w", err)
	}
	return sh, nil
}

func validShareStatus(s string) bool {
	switch s {
	case StatusScheduled, StatusActive, StatusPaused, StatusExpired, StatusRevoked, StatusExhausted:
		return true
	}
	return false
}

func (s *Service) ListShares(ctx context.Context, lenderID, status string, limit int, cursor string) ([]Share, error) {
	if status != "" && !validShareStatus(status) {
		return nil, &ValidationError{Fields: map[string]string{"status": "unknown share status"}}
	}
	after, n := pageArgs(limit, cursor)
	rows, err := s.pool.Query(ctx, `SELECT `+shareColumns+shareFrom+`
		WHERE s.lender_id = $1 AND ($2 = '' OR s.status = $2) AND ($3::uuid IS NULL OR s.id < $3::uuid)
		ORDER BY s.id DESC LIMIT $4`, lenderID, status, after, n)
	if err != nil {
		return nil, fmt.Errorf("resource: list shares: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Share, error) { return scanShare(r) })
	if err != nil {
		return nil, fmt.Errorf("resource: list shares: %w", err)
	}
	return out, nil
}

// lockShareProvider locks the provider before the share, the order DeleteProvider and UpdateProvider
// take them in, so the two cannot deadlock. It returns the provider's models, none if it is deleted.
func lockShareProvider(ctx context.Context, tx pgx.Tx, lenderID, shareID string) ([]string, error) {
	if !isID(shareID) {
		return nil, ErrNotFound
	}
	var models []string
	var deleted bool
	err := tx.QueryRow(ctx, `SELECT ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id),
			p.deleted_at IS NOT NULL
		FROM providers p WHERE p.id = (SELECT s.provider_id FROM shares s WHERE s.id = $1 AND s.lender_id = $2)
		FOR SHARE OF p`, shareID, lenderID).Scan(&models, &deleted)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("resource: lock share provider: %w", err)
	}
	if deleted {
		return nil, nil
	}
	return models, nil
}

// Grantees get ErrNotFound too: only the lender may change a share.
func lockLenderShare(ctx context.Context, tx pgx.Tx, lenderID, id string) (Share, error) {
	if !isID(id) {
		return Share{}, ErrNotFound
	}
	sh, err := scanShare(tx.QueryRow(ctx, `SELECT `+shareColumns+shareFrom+`
		WHERE s.id = $1 AND s.lender_id = $2 FOR NO KEY UPDATE OF s`, id, lenderID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Share{}, ErrNotFound
	}
	if err != nil {
		return Share{}, fmt.Errorf("resource: lock share: %w", err)
	}
	return sh, nil
}

func partiesOf(sh Share) shareParties {
	p := shareParties{id: sh.ID, lender: sh.Lender.ID}
	if sh.Grantee.Type == GranteeGroup {
		p.group = sh.Grantee.ID
	} else {
		p.user = sh.Grantee.ID
	}
	return p
}

func (s *Service) UpdateShare(ctx context.Context, lenderID, id string, in ShareUpdate) (Share, error) {
	f := fieldErrors{}
	checkLimits(f, in.USDLimit, in.RequestLimit, in.MaxOutputTokens)
	if in.Models != nil {
		checkModels(f, in.Models)
	}
	if in.ApprovalMode != nil && *in.ApprovalMode != ApprovalAuto && *in.ApprovalMode != ApprovalAsk {
		f.add("approval_mode", "must be auto or ask")
	}
	if err := f.err(); err != nil {
		return Share{}, err
	}

	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		providerModels, err := lockShareProvider(ctx, tx, lenderID, id)
		if err != nil {
			return err
		}
		cur, err := lockLenderShare(ctx, tx, lenderID, id)
		if err != nil {
			return err
		}
		if isTerminal(cur.Status) {
			return stoppedShare(cur.Status)
		}
		now := s.clock()
		next := cur.Terms
		mode := cur.ApprovalMode
		if in.EndsAt != nil {
			next.EndsAt = in.EndsAt.UTC().Truncate(time.Microsecond)
			if !next.EndsAt.After(*cur.Terms.StartsAt) {
				f.add("ends_at", "must be after starts_at")
			} else if !next.EndsAt.After(now) {
				f.add("ends_at", "must be in the future")
			}
		}
		if in.SetUSDLimit {
			next.USDLimit = in.USDLimit
		}
		if in.SetRequestLimit {
			next.RequestLimit = in.RequestLimit
		}
		if in.SetMaxOutputTokens {
			next.MaxOutputTokens = in.MaxOutputTokens
		}
		if in.ApprovalMode != nil {
			mode = *in.ApprovalMode
		}
		if in.Models != nil {
			checkModelSubset(f, in.Models, providerModels)
			next.Models = in.Models
		}
		if err := f.err(); err != nil {
			return err
		}

		status := statusFor(cur.Status, *next.StartsAt, next.EndsAt,
			limitsUsedUp(next.USDLimit, next.RequestLimit, cur.Spent.Nanos(), cur.RequestsUsed), now)
		if _, err := tx.Exec(ctx, `UPDATE shares SET ends_at = $2, usd_limit_nano = $3, request_limit = $4,
			max_output_tokens = $5, approval_mode = $6, status = $7, updated_at = $8 WHERE id = $1`,
			id, next.EndsAt, nanosOrNil(next.USDLimit), next.RequestLimit, next.MaxOutputTokens, mode, status, now); err != nil {
			return fmt.Errorf("resource: update share: %w", err)
		}
		if in.Models != nil {
			if _, err := tx.Exec(ctx, `DELETE FROM share_models WHERE share_id = $1`, id); err != nil {
				return fmt.Errorf("resource: replace share models: %w", err)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO share_models (share_id, model) SELECT $1, unnest($2::text[])`,
				id, in.Models); err != nil {
				return fmt.Errorf("resource: replace share models: %w", err)
			}
		}
		return notifyGrantees(ctx, tx, partiesOf(cur), "share_changed", "Share updated",
			"The terms of a share with you changed.")
	})
	if err != nil {
		return Share{}, err
	}
	return s.GetShare(ctx, lenderID, id)
}

const (
	ActionPause  = "pause"
	ActionResume = "resume"
	ActionRevoke = "revoke"
)

// ChangeShareState: pausing does not stop requests already admitted; only revoking calls OnSharesStopped.
func (s *Service) ChangeShareState(ctx context.Context, lenderID, id, action string) (Share, error) {
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		cur, err := lockLenderShare(ctx, tx, lenderID, id)
		if err != nil {
			return err
		}
		now := s.clock()
		var status, title string
		switch {
		case action == ActionPause && cur.Status == StatusActive:
			status, title = StatusPaused, "Share paused"
		case action == ActionResume && cur.Status == StatusPaused:
			used := limitsUsedUp(cur.Terms.USDLimit, cur.Terms.RequestLimit, cur.Spent.Nanos(), cur.RequestsUsed)
			status, title = statusFor(StatusActive, *cur.Terms.StartsAt, cur.Terms.EndsAt, used, now), "Share resumed"
		case action == ActionRevoke && !isTerminal(cur.Status):
			status, title = StatusRevoked, "Share revoked"
		case action != ActionPause && action != ActionResume && action != ActionRevoke:
			return ErrNotFound
		case isTerminal(cur.Status):
			return stoppedShare(cur.Status)
		case action == ActionPause && cur.Status == StatusPaused:
			return conflict("This share is already paused.")
		case action == ActionPause:
			return conflict("Only an active share can be paused.")
		default:
			return conflict("This share is not paused.")
		}
		if _, err := tx.Exec(ctx, `UPDATE shares SET status = $2, updated_at = $3 WHERE id = $1`, id, status, now); err != nil {
			return fmt.Errorf("resource: change share state: %w", err)
		}
		return notifyGrantees(ctx, tx, partiesOf(cur), "share_changed", title, "A share with you changed state.")
	})
	if err != nil {
		return Share{}, err
	}
	if action == ActionRevoke {
		s.sharesStopped([]string{id}, ErrShareRevoked)
	}
	return s.GetShare(ctx, lenderID, id)
}

type shareParties struct {
	id, lender string
	user       string
	group      string
}

func granteeUsers(ctx context.Context, q storage.Querier, p shareParties) ([]string, error) {
	if p.user != "" {
		return []string{p.user}, nil
	}
	rows, err := q.Query(ctx, `SELECT user_id::text FROM group_members WHERE group_id = $1 AND user_id <> $2
		ORDER BY user_id`, p.group, p.lender)
	if err != nil {
		return nil, fmt.Errorf("resource: list grantee members: %w", err)
	}
	users, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("resource: list grantee members: %w", err)
	}
	return users, nil
}

func notifyUsers(ctx context.Context, q storage.Querier, users []string, shareID, kind, title, body string) error {
	for _, u := range users {
		if err := storage.InsertNotification(ctx, q, storage.Notification{
			UserID: u, Kind: kind, Title: title, Body: body, SubjectType: "share", SubjectID: shareID,
		}); err != nil {
			return err
		}
	}
	return nil
}

func notifyGrantees(ctx context.Context, q storage.Querier, p shareParties, kind, title, body string) error {
	users, err := granteeUsers(ctx, q, p)
	if err != nil {
		return err
	}
	return notifyUsers(ctx, q, users, p.id, kind, title, body)
}

// where is a fixed SQL fragment over shares s, never user input.
func (s *Service) revokeShares(ctx context.Context, tx pgx.Tx, where string, args []any, title, body string) ([]string, error) {
	rows, err := tx.Query(ctx, `UPDATE shares s SET status = 'revoked', updated_at = now()
		WHERE s.status NOT IN ('revoked', 'expired') AND (`+where+`)
		RETURNING s.id::text, s.lender_id::text, COALESCE(s.grantee_user_id::text, ''), COALESCE(s.grantee_group_id::text, '')`,
		args...)
	if err != nil {
		return nil, fmt.Errorf("resource: revoke shares: %w", err)
	}
	revoked, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (shareParties, error) {
		var p shareParties
		return p, r.Scan(&p.id, &p.lender, &p.user, &p.group)
	})
	if err != nil {
		return nil, fmt.Errorf("resource: revoke shares: %w", err)
	}
	ids := make([]string, 0, len(revoked))
	for _, p := range revoked {
		if err := notifyGrantees(ctx, tx, p, "share_changed", title, body); err != nil {
			return nil, err
		}
		ids = append(ids, p.id)
	}
	return ids, nil
}

func (s *Service) RevokeDirectShares(ctx context.Context, tx pgx.Tx, a, b string) error {
	_, err := s.revokeShares(ctx, tx,
		`(s.lender_id = $1 AND s.grantee_user_id = $2) OR (s.lender_id = $2 AND s.grantee_user_id = $1)`,
		[]any{a, b}, "Share revoked", "A share ended because the friendship ended.")
	return err
}

// RevokeGroupShares also hides the lender's providers from the group they left.
func (s *Service) RevokeGroupShares(ctx context.Context, tx pgx.Tx, groupID, lenderID string) error {
	if _, err := tx.Exec(ctx, `DELETE FROM provider_visible_groups v USING providers p
		WHERE v.provider_id = p.id AND v.group_id = $1 AND p.owner_id = $2`, groupID, lenderID); err != nil {
		return fmt.Errorf("resource: hide providers from group: %w", err)
	}
	_, err := s.revokeShares(ctx, tx, `s.grantee_group_id = $1 AND s.lender_id = $2`,
		[]any{groupID, lenderID}, "Share revoked", "A group share ended because its lender left the group.")
	return err
}
