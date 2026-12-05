package resource

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const (
	statusScheduled = "scheduled"
	statusActive    = "active"
	statusPaused    = "paused"
	statusExpired   = "expired"
	statusRevoked   = "revoked"
	statusExhausted = "exhausted"

	approvalAuto = "auto"
	approvalAsk  = "ask"

	granteeTypeUser  = "user"
	granteeTypeGroup = "group"

	maxRequestLimit = 1_000_000_000
	maxOutputTokens = 1_000_000
)

type shareTerms struct {
	StartsAt        *time.Time // nil in a request means when the share is created
	EndsAt          time.Time
	USDLimit        *accounting.Money
	RequestLimit    *int
	MaxOutputTokens *int
	Models          []string
}

type granteeRef struct {
	Type        string
	ID          string
	DisplayName string
}

type providerRef struct {
	ID, Kind, DisplayName string
}

type share struct {
	ID           string
	Provider     providerRef
	Lender       api.UserRef
	Grantee      granteeRef
	Status       string
	ApprovalMode string
	Terms        shareTerms
	Spent        accounting.Money
	Reserved     accounting.Money
	RequestsUsed int
	CreatedAt    time.Time
}

// remaining is never negative; ok is false when the share has no USD cap.
func (sh share) remaining() (remaining accounting.Money, ok bool) {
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

type shareCreate struct {
	ProviderID   string
	Grantee      granteeRef
	ApprovalMode string
	Terms        shareTerms
}

// shareUpdate: Set* with a nil value removes that limit.
type shareUpdate struct {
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

func scanShare(row pgx.Row) (share, error) {
	var (
		sh                 share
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
		return share{}, err
	}
	sh.Grantee.Type, sh.Grantee.ID = granteeTypeUser, granteeUser
	if group != "" {
		sh.Grantee.Type, sh.Grantee.ID = granteeTypeGroup, group
	}
	sh.Terms.StartsAt = &startsAt
	if usdLimit != nil {
		m := accounting.FromNanos(*usdLimit)
		sh.Terms.USDLimit = &m
	}
	sh.Spent, sh.Reserved = accounting.FromNanos(spent), accounting.FromNanos(reserved)
	return sh, nil
}

func isTerminal(status string) bool { return status == statusRevoked || status == statusExpired }

func stoppedShare(status string) error {
	if status == statusRevoked {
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
		return statusExpired
	case current == statusPaused:
		return statusPaused
	case limitsUsedUp:
		return statusExhausted
	case now.Before(startsAt):
		return statusScheduled
	default:
		return statusActive
	}
}

func limitsUsedUp(usdLimit *accounting.Money, requestLimit *int, spent int64, requestsUsed int) bool {
	return usdLimit != nil && spent >= usdLimit.Nanos() || requestLimit != nil && requestsUsed >= *requestLimit
}

func checkTerms(f fieldErrors, t shareTerms, now time.Time) time.Time {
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

// The Codex backend takes no output limit, so a share of it cannot promise one.
func checkOutputCap(f fieldErrors, kind string, maxOutput *int) {
	if kind == kindChatGPTCodex && maxOutput != nil {
		f.add("max_output_tokens", "not allowed on a share of a chatgpt_codex provider")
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
func liveProviderModels(ctx context.Context, tx pgx.Tx, providerID, ownerID string) (models []string, kind string, err error) {
	err = tx.QueryRow(ctx, `SELECT ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id), p.kind
		FROM providers p WHERE p.id = $1 AND p.owner_id = $2 AND p.deleted_at IS NULL FOR SHARE`,
		providerID, ownerID).Scan(&models, &kind)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, "", ErrNotFound
	}
	if err != nil {
		return nil, "", fmt.Errorf("resource: lock provider: %w", err)
	}
	return models, kind, nil
}

func nanosOrNil(m *accounting.Money) *int64 {
	if m == nil {
		return nil
	}
	n := m.Nanos()
	return &n
}

func insertShare(ctx context.Context, tx pgx.Tx, providerID, lenderID string, grantee granteeRef, mode string,
	t shareTerms, starts, now time.Time) (string, error) {
	var granteeUser, granteeGroup *string
	if grantee.Type == granteeTypeGroup {
		granteeGroup = &grantee.ID
	} else {
		granteeUser = &grantee.ID
	}
	var id string
	err := tx.QueryRow(ctx, `INSERT INTO shares (provider_id, lender_id, grantee_user_id, grantee_group_id,
			approval_mode, status, starts_at, ends_at, usd_limit_nano, request_limit, max_output_tokens,
			created_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12) RETURNING id::text`,
		providerID, lenderID, granteeUser, granteeGroup, mode, statusFor(statusActive, starts, t.EndsAt, false, now),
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
	if err := tx.QueryRow(ctx, `SELECT `+shareNamesSQL+` FROM shares s WHERE s.id = $1`, id).Scan(g.names()...); err != nil {
		return "", fmt.Errorf("resource: read share names: %w", err)
	}
	body := fmt.Sprintf("%s shared %s with you.", g.lenderName, g.providerName)
	switch {
	case mode == approvalAsk:
		body = fmt.Sprintf("%s shared %s with you; %s", g.lenderName, g.providerName, askForAccess)
	case starts.After(now):
		body = fmt.Sprintf("%s shared %s with you, starting %s.", g.lenderName, g.providerName, starts.UTC().Format(noticeTime))
	}
	return id, notifyGrantees(ctx, tx, g, "share_created", "New share", body)
}

const (
	noticeTime   = "2006-01-02 15:04 UTC"
	askForAccess = "ask for access with /borrow or on the Borrow page."
)

func (s *Service) createShare(ctx context.Context, lenderID string, in shareCreate) (share, error) {
	if !isID(in.ProviderID) {
		return share{}, ErrNotFound
	}
	f := fieldErrors{}
	if in.ApprovalMode != approvalAuto && in.ApprovalMode != approvalAsk {
		f.add("approval_mode", "must be auto or ask")
	}
	if in.Grantee.Type != granteeTypeUser && in.Grantee.Type != granteeTypeGroup {
		f.add("grantee.type", "must be user or group")
	} else if !isID(in.Grantee.ID) {
		f.add("grantee.id", "must be an id")
	}
	now := s.clock()
	starts := checkTerms(f, in.Terms, now)
	if err := f.err(); err != nil {
		return share{}, err
	}

	var id string
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		models, kind, err := liveProviderModels(ctx, tx, in.ProviderID, lenderID)
		if err != nil {
			return err
		}
		if in.Grantee.Type == granteeTypeUser {
			ok, err := areFriends(ctx, tx, lenderID, in.Grantee.ID)
			if err != nil {
				return err
			}
			if !ok {
				return errForbidden // also for unknown users, so handles cannot be probed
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
		checkOutputCap(f, kind, in.Terms.MaxOutputTokens)
		if err := f.err(); err != nil {
			return err
		}
		id, err = insertShare(ctx, tx, in.ProviderID, lenderID, in.Grantee, in.ApprovalMode, in.Terms, starts, now)
		return err
	})
	if err != nil {
		return share{}, err
	}
	return s.getShare(ctx, lenderID, id)
}

func (s *Service) getShare(ctx context.Context, userID, id string) (share, error) {
	if !isID(id) {
		return share{}, ErrNotFound
	}
	sh, err := scanShare(s.pool.QueryRow(ctx, `SELECT `+shareColumns+shareFrom+`
		WHERE s.id = $1 AND (s.lender_id = $2 OR s.grantee_user_id = $2 OR EXISTS (
			SELECT 1 FROM group_members gm WHERE gm.group_id = s.grantee_group_id AND gm.user_id = $2))`, id, userID))
	if errors.Is(err, pgx.ErrNoRows) {
		return share{}, ErrNotFound
	}
	if err != nil {
		return share{}, fmt.Errorf("resource: get share: %w", err)
	}
	return sh, nil
}

func validShareStatus(s string) bool {
	switch s {
	case statusScheduled, statusActive, statusPaused, statusExpired, statusRevoked, statusExhausted:
		return true
	}
	return false
}

func (s *Service) listShares(ctx context.Context, lenderID, status string, limit int, cursor string) ([]share, error) {
	if status != "" && !validShareStatus(status) {
		return nil, &validationError{Fields: map[string]string{"status": "unknown share status"}}
	}
	after, err := api.CursorArg(cursor)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+shareColumns+shareFrom+`
		WHERE s.lender_id = $1 AND ($2 = '' OR s.status = $2) AND ($3::uuid IS NULL OR s.id < $3::uuid)
		ORDER BY s.id DESC LIMIT $4`, lenderID, status, after, limit+1)
	if err != nil {
		return nil, fmt.Errorf("resource: list shares: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (share, error) { return scanShare(r) })
	if err != nil {
		return nil, fmt.Errorf("resource: list shares: %w", err)
	}
	return out, nil
}

// lockShareProvider locks the provider before the share, the order deleteProvider and updateProvider
// take them in, so the two cannot deadlock. It returns the provider's kind and models, none if it
// is deleted.
func lockShareProvider(ctx context.Context, tx pgx.Tx, lenderID, shareID string) (models []string, kind string, err error) {
	if !isID(shareID) {
		return nil, "", ErrNotFound
	}
	var deleted bool
	err = tx.QueryRow(ctx, `SELECT ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id),
			p.kind, p.deleted_at IS NOT NULL
		FROM providers p WHERE p.id = (SELECT s.provider_id FROM shares s WHERE s.id = $1 AND s.lender_id = $2)
		FOR SHARE OF p`, shareID, lenderID).Scan(&models, &kind, &deleted)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, "", ErrNotFound
	}
	if err != nil {
		return nil, "", fmt.Errorf("resource: lock share provider: %w", err)
	}
	if deleted {
		return nil, kind, nil
	}
	return models, kind, nil
}

// Grantees get ErrNotFound too: only the lender may change a share.
func lockLenderShare(ctx context.Context, tx pgx.Tx, lenderID, id string) (share, error) {
	if !isID(id) {
		return share{}, ErrNotFound
	}
	sh, err := scanShare(tx.QueryRow(ctx, `SELECT `+shareColumns+shareFrom+`
		WHERE s.id = $1 AND s.lender_id = $2 FOR NO KEY UPDATE OF s`, id, lenderID))
	if errors.Is(err, pgx.ErrNoRows) {
		return share{}, ErrNotFound
	}
	if err != nil {
		return share{}, fmt.Errorf("resource: lock share: %w", err)
	}
	return sh, nil
}

func partiesOf(sh share) shareParties {
	p := shareParties{id: sh.ID, lender: sh.Lender.ID}
	if sh.Grantee.Type == granteeTypeGroup {
		p.group, p.groupName = sh.Grantee.ID, sh.Grantee.DisplayName
	} else {
		p.user = sh.Grantee.ID
	}
	return p
}

func (s *Service) updateShare(ctx context.Context, lenderID, id string, in shareUpdate) (share, error) {
	f := fieldErrors{}
	checkLimits(f, in.USDLimit, in.RequestLimit, in.MaxOutputTokens)
	if in.Models != nil {
		checkModels(f, in.Models)
	}
	if in.ApprovalMode != nil && *in.ApprovalMode != approvalAuto && *in.ApprovalMode != approvalAsk {
		f.add("approval_mode", "must be auto or ask")
	}
	if err := f.err(); err != nil {
		return share{}, err
	}

	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		providerModels, kind, err := lockShareProvider(ctx, tx, lenderID, id)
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
			checkOutputCap(f, kind, in.MaxOutputTokens)
		}
		if in.ApprovalMode != nil {
			mode = *in.ApprovalMode
		}
		if in.Models != nil {
			checkModelSubset(f, in.Models, providerModels)
		}
		if err := f.err(); err != nil {
			return err
		}

		status := statusFor(cur.Status, *next.StartsAt, next.EndsAt,
			limitsUsedUp(next.USDLimit, next.RequestLimit, cur.Spent.Nanos(), cur.RequestsUsed), now)
		starting := cur.Status == statusScheduled && status == statusActive
		if starting {
			status = statusScheduled // startShares makes it active
		}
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
		if starting {
			if err := startShares(ctx, tx, now, `s.id = $2`, id); err != nil {
				return err
			}
		}
		body := fmt.Sprintf("%s changed the terms of your share of %s.", cur.Lender.DisplayName, cur.Provider.DisplayName)
		if cur.ApprovalMode == approvalAuto && mode == approvalAsk {
			body = fmt.Sprintf("%s now approves each request for %s; %s", cur.Lender.DisplayName, cur.Provider.DisplayName, askForAccess)
		}
		return notifyGrantees(ctx, tx, partiesOf(cur), "share_changed", "Share updated", body)
	})
	if err != nil {
		return share{}, err
	}
	return s.getShare(ctx, lenderID, id)
}

const (
	actionPause  = "pause"
	actionResume = "resume"
	actionRevoke = "revoke"
)

// changeShareState: pausing does not stop requests already admitted; only revoking calls OnSharesStopped.
func (s *Service) changeShareState(ctx context.Context, lenderID, id, action string) (share, error) {
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		cur, err := lockLenderShare(ctx, tx, lenderID, id)
		if err != nil {
			return err
		}
		now := s.clock()
		var status, title, did string
		switch {
		case action == actionPause && cur.Status == statusActive:
			status, title, did = statusPaused, "Share paused", "paused"
		case action == actionResume && cur.Status == statusPaused:
			used := limitsUsedUp(cur.Terms.USDLimit, cur.Terms.RequestLimit, cur.Spent.Nanos(), cur.RequestsUsed)
			status, title, did = statusFor(statusActive, *cur.Terms.StartsAt, cur.Terms.EndsAt, used, now), "Share resumed", "resumed"
		case action == actionRevoke && !isTerminal(cur.Status):
			status, title, did = statusRevoked, "Share revoked", "revoked"
		case isTerminal(cur.Status):
			return stoppedShare(cur.Status)
		case action == actionPause && cur.Status == statusPaused:
			return conflict("This share is already paused.")
		case action == actionPause:
			return conflict("Only an active share can be paused.")
		default:
			return conflict("This share is not paused.")
		}
		if _, err := tx.Exec(ctx, `UPDATE shares SET status = $2, updated_at = $3 WHERE id = $1`, id, status, now); err != nil {
			return fmt.Errorf("resource: change share state: %w", err)
		}
		return notifyGranteesNamingEnd(ctx, tx, partiesOf(cur), "share_changed", title, func(until string) string {
			return fmt.Sprintf("%s %s your share of %s%s.", cur.Lender.DisplayName, did, cur.Provider.DisplayName, until)
		})
	})
	if err != nil {
		return share{}, err
	}
	if action == actionRevoke {
		s.sharesStopped([]string{id}, ErrShareRevoked)
	}
	return s.getShare(ctx, lenderID, id)
}

type shareParties struct {
	id, lender string
	user       string
	group      string
	groupName  string // when set, notifyGrantees names the group in the body

	lenderName, userName, providerName string
}

// shareNamesSQL selects, over shares s, what shareParties.names scans.
const shareNamesSQL = `(SELECT u.display_name FROM users u WHERE u.id = s.lender_id),
	COALESCE((SELECT u.display_name FROM users u WHERE u.id = s.grantee_user_id), ''),
	COALESCE((SELECT g.name FROM groups g WHERE g.id = s.grantee_group_id), ''),
	(SELECT p.display_name FROM providers p WHERE p.id = s.provider_id)`

func (p *shareParties) names() []any {
	return []any{&p.lenderName, &p.userName, &p.groupName, &p.providerName}
}

func inGroup(groupName string) string {
	if groupName == "" {
		return ""
	}
	return fmt.Sprintf(" The share is with the group \"%s\".", groupName)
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

// notifyUsers and notifyEach insert one row per user in users' order, in one statement, so a
// group share's notice costs one round trip while the caller holds the share's row lock.
func notifyUsers(ctx context.Context, q storage.Querier, users []string, shareID, kind, title, body string) error {
	if len(users) == 0 {
		return nil
	}
	if _, err := q.Exec(ctx, `INSERT INTO notifications (user_id, kind, title, body, subject_type, subject_id)
		SELECT u.id, $2, $3, $4, 'share', $5 FROM unnest($1::uuid[]) WITH ORDINALITY AS u(id, n) ORDER BY u.n`,
		users, kind, title, body, shareID); err != nil {
		return fmt.Errorf("resource: insert notifications: %w", err)
	}
	return nil
}

// bodies[i] is users[i]'s body.
func notifyEach(ctx context.Context, q storage.Querier, users, bodies []string, shareID, kind, title string) error {
	if _, err := q.Exec(ctx, `INSERT INTO notifications (user_id, kind, title, body, subject_type, subject_id)
		SELECT u.id, $3, $4, u.body, 'share', $5 FROM unnest($1::uuid[], $2::text[]) WITH ORDINALITY AS u(id, body, n)
		ORDER BY u.n`, users, bodies, kind, title, shareID); err != nil {
		return fmt.Errorf("resource: insert notifications: %w", err)
	}
	return nil
}

func notifyGrantees(ctx context.Context, q storage.Querier, p shareParties, kind, title, body string) error {
	users, err := granteeUsers(ctx, q, p)
	if err != nil {
		return err
	}
	return notifyUsers(ctx, q, users, p.id, kind, title, body+inGroup(p.groupName))
}

// notifyGranteesNamingEnd tells each grantee user who holds another live share of the same
// provider from the same lender which share this is: until is then " until <ends_at>", else "".
func notifyGranteesNamingEnd(ctx context.Context, q storage.Querier, p shareParties, kind, title string, body func(until string) string) error {
	users, err := granteeUsers(ctx, q, p)
	if err != nil || len(users) == 0 {
		return err
	}
	rows, err := q.Query(ctx, `SELECT x.id, s.ends_at FROM shares s, unnest($2::text[]) AS x(id)
		WHERE s.id = $1 AND EXISTS (SELECT 1 FROM shares t
			WHERE t.provider_id = s.provider_id AND t.lender_id = s.lender_id AND t.id <> s.id
				AND t.status NOT IN ('revoked', 'expired')
				AND (t.grantee_user_id = x.id::uuid
					OR t.grantee_group_id IN (SELECT m.group_id FROM group_members m WHERE m.user_id = x.id::uuid)))`,
		p.id, users)
	if err != nil {
		return fmt.Errorf("resource: find twin shares: %w", err)
	}
	until := map[string]string{}
	var (
		user string
		end  time.Time
	)
	if _, err := pgx.ForEachRow(rows, []any{&user, &end}, func() error {
		until[user] = " until " + end.UTC().Format(noticeTime)
		return nil
	}); err != nil {
		return fmt.Errorf("resource: find twin shares: %w", err)
	}
	bodies := make([]string, len(users))
	for i, u := range users {
		bodies[i] = body(until[u]) + inGroup(p.groupName)
	}
	return notifyEach(ctx, q, users, bodies, p.id, kind, title)
}

const partiesSQL = `s.id::text, s.lender_id::text, COALESCE(s.grantee_user_id::text, ''),
	COALESCE(s.grantee_group_id::text, ''), ` + shareNamesSQL

func collectParties(rows pgx.Rows) ([]shareParties, error) {
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (shareParties, error) {
		var p shareParties
		return p, r.Scan(append([]any{&p.id, &p.lender, &p.user, &p.group}, p.names()...)...)
	})
}

// where is a fixed SQL fragment over shares s, never user input. Paths that lock several shares
// lock them in id order, at the strength the UPDATE takes, so they cannot deadlock each other.
func revokeRows(ctx context.Context, tx pgx.Tx, where string, args []any) ([]shareParties, error) {
	rows, err := tx.Query(ctx, `WITH locked AS MATERIALIZED (SELECT s.id FROM shares s
			WHERE s.status NOT IN ('revoked', 'expired') AND (`+where+`) ORDER BY s.id FOR NO KEY UPDATE)
		UPDATE shares s SET status = 'revoked', updated_at = now() FROM locked WHERE s.id = locked.id
		RETURNING `+partiesSQL, args...)
	if err != nil {
		return nil, fmt.Errorf("resource: revoke shares: %w", err)
	}
	revoked, err := collectParties(rows)
	if err != nil {
		return nil, fmt.Errorf("resource: revoke shares: %w", err)
	}
	return revoked, nil
}

// startShares makes every scheduled-to-active change, so "Share started" goes out once per share.
// where is a fixed SQL fragment over shares s, never user input; now is $1 and args follow it.
func startShares(ctx context.Context, tx pgx.Tx, now time.Time, where string, args ...any) error {
	rows, err := tx.Query(ctx, `UPDATE shares s SET status = 'active', updated_at = $1
		WHERE s.status = 'scheduled' AND s.starts_at <= $1 AND s.ends_at > $1 AND (`+where+`)
		RETURNING `+partiesSQL, append([]any{now}, args...)...)
	if err != nil {
		return fmt.Errorf("resource: start shares: %w", err)
	}
	started, err := collectParties(rows)
	if err != nil {
		return fmt.Errorf("resource: start shares: %w", err)
	}
	for _, p := range started {
		if err := notifyGrantees(ctx, tx, p, "share_changed", "Share started",
			fmt.Sprintf("Your share of %s from %s has started.", p.providerName, p.lenderName)); err != nil {
			return err
		}
	}
	return nil
}

// bodyFormat takes the display names of the share's lender and provider, in that order.
func (s *Service) revokeShares(ctx context.Context, tx pgx.Tx, where string, args []any, bodyFormat string) ([]string, error) {
	revoked, err := revokeRows(ctx, tx, where, args)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(revoked))
	for _, p := range revoked {
		body := fmt.Sprintf(bodyFormat, p.lenderName, p.providerName)
		if err := notifyGrantees(ctx, tx, p, "share_changed", "Share revoked", body); err != nil {
			return nil, err
		}
		ids = append(ids, p.id)
	}
	return ids, nil
}

// RevokeDirectShares tells the other side of each share that ended, never the actor.
func (s *Service) RevokeDirectShares(ctx context.Context, tx pgx.Tx, actorID, otherID string) error {
	revoked, err := revokeRows(ctx, tx,
		`(s.lender_id = $1 AND s.grantee_user_id = $2) OR (s.lender_id = $2 AND s.grantee_user_id = $1)`,
		[]any{actorID, otherID})
	if err != nil {
		return err
	}
	for _, p := range revoked {
		if p.lender == actorID {
			err = notifyGrantees(ctx, tx, p, "share_changed", "Share revoked",
				fmt.Sprintf("You and %s are no longer friends, so your share of %s ended.", p.lenderName, p.providerName))
		} else {
			err = notifyUsers(ctx, tx, []string{p.lender}, p.id, "share_changed", "Share revoked",
				fmt.Sprintf("%s ended your friendship, so your share of %s with them ended.", p.userName, p.providerName))
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// RevokeGroupShares runs when memberID left the group or actorID removed them. It also hides
// the member's providers from the group, and tells a removed member which shares they lost or lent.
func (s *Service) RevokeGroupShares(ctx context.Context, tx pgx.Tx, groupID, memberID, actorID string) error {
	if _, err := tx.Exec(ctx, `DELETE FROM provider_visible_groups v USING providers p
		WHERE v.provider_id = p.id AND v.group_id = $1 AND p.owner_id = $2`, groupID, memberID); err != nil {
		return fmt.Errorf("resource: hide providers from group: %w", err)
	}
	revoked, err := revokeRows(ctx, tx, `s.grantee_group_id = $1 AND s.lender_id = $2`, []any{groupID, memberID})
	if err != nil {
		return err
	}
	for _, p := range revoked {
		users, err := granteeUsers(ctx, tx, p)
		if err != nil {
			return err
		}
		users = slices.DeleteFunc(users, func(u string) bool { return u == actorID })
		body := fmt.Sprintf("%s is no longer in the group, so your share of %s ended.", p.lenderName, p.providerName)
		if err := notifyUsers(ctx, tx, users, p.id, "share_changed", "Share revoked", body+inGroup(p.groupName)); err != nil {
			return err
		}
		if memberID == actorID {
			continue
		}
		body = fmt.Sprintf("You were removed from the group \"%s\", so your share of %s with it ended.", p.groupName, p.providerName)
		if err := notifyUsers(ctx, tx, []string{memberID}, p.id, "share_changed", "Removed from group", body); err != nil {
			return err
		}
	}
	if memberID == actorID {
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT s.id::text, `+shareNamesSQL+` FROM shares s
		WHERE s.grantee_group_id = $1 AND s.lender_id <> $2 AND s.status NOT IN ('revoked', 'expired')
			AND EXISTS (SELECT 1 FROM providers p WHERE p.id = s.provider_id AND p.deleted_at IS NULL)
		ORDER BY s.created_at, s.id`, groupID, memberID)
	if err != nil {
		return fmt.Errorf("resource: list lost group shares: %w", err)
	}
	lost, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (shareParties, error) {
		var p shareParties
		return p, r.Scan(append([]any{&p.id}, p.names()...)...)
	})
	if err != nil {
		return fmt.Errorf("resource: list lost group shares: %w", err)
	}
	for _, p := range lost {
		body := fmt.Sprintf("You were removed from the group \"%s\", so you can no longer use %s's share of %s.",
			p.groupName, p.lenderName, p.providerName)
		if err := notifyUsers(ctx, tx, []string{memberID}, p.id, "share_changed", "Removed from group", body); err != nil {
			return err
		}
	}
	return nil
}
