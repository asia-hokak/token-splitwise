package resource

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const DefaultMaxOutputTokens = 4096

type AdmitRequest struct {
	MaxOutputTokens int // 0 = unspecified
	// Estimate prices the worst case; nil or priced=false means the model has no rate card.
	// It runs while the share row is locked: query only through q, never a second pool
	// connection, or concurrent admissions exhaust the pool and deadlock.
	Estimate func(ctx context.Context, q storage.Querier, kind string, maxOutputTokens int) (reserve accounting.Money, priced bool)
}

type Admission struct {
	ShareID         string // "" for own-resource use
	ProviderID      string
	ProviderKind    string
	BaseURL         string
	Model           string
	LenderID        string
	GroupID         string
	Credential      []byte // decrypted: never log or persist it
	MaxOutputTokens int
	ReservedNano    int64 // pass to Settle or Release
}

var (
	errNotAShare = errors.New("resource: not a share id")
	errPastEnd   = errors.New("resource: share period ended before the sweeper expired it")
)

// Admit holds the share row lock from the checks to the reservation, so concurrent
// requests can never reserve past the USD limit. id is a share id or an own provider id.
// Share row locks are FOR NO KEY UPDATE throughout: usage_events' FK takes KEY SHARE on the
// row in the recording transaction, and FOR UPDATE would deadlock against it in Settle.
func (s *Service) Admit(ctx context.Context, userID, id, model string, req AdmitRequest) (Admission, error) {
	if !isID(id) {
		return Admission{}, ErrNotFound
	}
	var a Admission
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		a, err = s.admitShare(ctx, tx, userID, id, model, req)
		if errors.Is(err, errNotAShare) {
			a, err = s.admitOwn(ctx, tx, userID, id, model, req)
		}
		return err
	})
	if errors.Is(err, errPastEnd) {
		// Expire now so status, notifications and cancellation do not wait for the next sweep.
		if serr := s.sweep(ctx); serr != nil {
			slog.ErrorContext(ctx, "resource: share sweep failed", "err", serr)
		}
		err = ErrShareExpired
	}
	if err != nil {
		return Admission{}, err
	}
	return a, nil
}

func effectiveMaxOutput(requested int, shareCap *int) int {
	n := DefaultMaxOutputTokens
	if requested > 0 {
		n = requested
	}
	if shareCap != nil && *shareCap < n {
		n = *shareCap
	}
	return n
}

type credentialRow struct {
	ciphertext, nonce []byte
	version           int
}

func (s *Service) admitShare(ctx context.Context, tx pgx.Tx, userID, id, model string, req AdmitRequest) (Admission, error) {
	var (
		p                        shareParties
		providerID, status, mode string
		kind, baseURL            string
		startsAt, endsAt         time.Time
		usdLimit                 *int64
		requestLimit, maxOutput  *int
		spent, reserved          int64
		requestsUsed             int
		deleted, modelAllowed    bool
		cred                     credentialRow
	)
	err := tx.QueryRow(ctx, `SELECT s.provider_id::text, s.lender_id::text, COALESCE(s.grantee_user_id::text, ''),
			COALESCE(s.grantee_group_id::text, ''), s.status, s.approval_mode, s.starts_at, s.ends_at,
			s.usd_limit_nano, s.request_limit, s.max_output_tokens, s.spent_nano, s.reserved_nano, s.requests_used,
			p.kind, COALESCE(p.base_url, ''), p.deleted_at IS NOT NULL,
			p.credential_ciphertext, p.credential_nonce, p.credential_key_version,
			EXISTS (SELECT 1 FROM share_models sm WHERE sm.share_id = s.id AND sm.model = $2)
		FROM shares s JOIN providers p ON p.id = s.provider_id WHERE s.id = $1 FOR NO KEY UPDATE OF s`, id, model).Scan(
		&providerID, &p.lender, &p.user, &p.group, &status, &mode, &startsAt, &endsAt,
		&usdLimit, &requestLimit, &maxOutput, &spent, &reserved, &requestsUsed,
		&kind, &baseURL, &deleted, &cred.ciphertext, &cred.nonce, &cred.version, &modelAllowed)
	if errors.Is(err, pgx.ErrNoRows) {
		return Admission{}, errNotAShare
	}
	if err != nil {
		return Admission{}, fmt.Errorf("resource: lock share: %w", err)
	}
	p.id = id

	friends := false
	if p.user != "" {
		if p.user != userID {
			return Admission{}, ErrNotFound
		}
		if friends, err = areFriends(ctx, tx, userID, p.lender); err != nil {
			return Admission{}, err
		}
	} else if userID == p.lender {
		return Admission{}, ErrNotFound
	} else if ok, err := isMember(ctx, tx, p.group, userID); err != nil {
		return Admission{}, err
	} else if !ok {
		return Admission{}, ErrNotFound
	}

	now := s.clock()
	switch {
	case deleted || status == StatusRevoked || p.user != "" && !friends:
		return Admission{}, ErrShareRevoked
	case status == StatusExpired:
		return Admission{}, ErrShareExpired
	case !now.Before(endsAt):
		return Admission{}, errPastEnd
	case status == StatusPaused:
		return Admission{}, ErrSharePaused
	case status == StatusExhausted:
		return Admission{}, ErrLimitExhausted
	case now.Before(startsAt):
		return Admission{}, ErrShareScheduled
	case mode == ApprovalAsk:
		return Admission{}, ErrShareRequiresApproval
	case !modelAllowed:
		return Admission{}, ErrModelNotAllowed
	case requestLimit != nil && requestsUsed >= *requestLimit:
		return Admission{}, ErrLimitExhausted
	}

	a := Admission{ShareID: id, ProviderID: providerID, ProviderKind: kind, BaseURL: baseURL, Model: model,
		LenderID: p.lender, GroupID: p.group, MaxOutputTokens: effectiveMaxOutput(req.MaxOutputTokens, maxOutput)}
	if usdLimit != nil {
		var reserve accounting.Money
		priced := false
		if req.Estimate != nil {
			reserve, priced = req.Estimate(ctx, tx, kind, a.MaxOutputTokens)
		}
		if !priced {
			return Admission{}, ErrPricingUnavailable
		}
		a.ReservedNano = max(reserve.Nanos(), 0)
		committed, err := accounting.FromNanos(spent).Add(accounting.FromNanos(reserved))
		if err != nil {
			return Admission{}, ErrLimitExhausted
		}
		total, err := committed.Add(accounting.FromNanos(a.ReservedNano))
		if err != nil || total.Nanos() > *usdLimit {
			return Admission{}, ErrLimitExhausted
		}
	}

	requestsUsed++
	newStatus := StatusActive // a scheduled share whose period began is active, sweeper or not
	if requestLimit != nil && requestsUsed >= *requestLimit {
		newStatus = StatusExhausted // this request still runs; the next one is refused
	}
	if _, err := tx.Exec(ctx, `UPDATE shares SET requests_used = $2, reserved_nano = reserved_nano + $3,
		status = $4, updated_at = $5 WHERE id = $1`, id, requestsUsed, a.ReservedNano, newStatus, now); err != nil {
		return Admission{}, fmt.Errorf("resource: reserve: %w", err)
	}
	if requestLimit != nil {
		if note := limitCrossing(int64(requestsUsed-1), int64(requestsUsed), int64(*requestLimit)); note != "" {
			if err := notifyLimit(ctx, tx, p, note); err != nil {
				return Admission{}, err
			}
		}
	}

	if a.Credential, err = s.sealer.Open(providerID, cred.ciphertext, cred.nonce, cred.version); err != nil {
		return Admission{}, err
	}
	return a, nil
}

func (s *Service) admitOwn(ctx context.Context, tx pgx.Tx, userID, id, model string, req AdmitRequest) (Admission, error) {
	a := Admission{ProviderID: id, Model: model, LenderID: userID, MaxOutputTokens: effectiveMaxOutput(req.MaxOutputTokens, nil)}
	var (
		cred         credentialRow
		modelAllowed bool
	)
	err := tx.QueryRow(ctx, `SELECT p.kind, COALESCE(p.base_url, ''), p.credential_ciphertext, p.credential_nonce,
			p.credential_key_version, EXISTS (SELECT 1 FROM provider_models m WHERE m.provider_id = p.id AND m.model = $3)
		FROM providers p WHERE p.id = $1 AND p.owner_id = $2 AND p.deleted_at IS NULL`, id, userID, model).Scan(
		&a.ProviderKind, &a.BaseURL, &cred.ciphertext, &cred.nonce, &cred.version, &modelAllowed)
	if errors.Is(err, pgx.ErrNoRows) {
		return Admission{}, ErrNotFound
	}
	if err != nil {
		return Admission{}, fmt.Errorf("resource: find own provider: %w", err)
	}
	if !modelAllowed {
		return Admission{}, ErrModelNotAllowed
	}
	if a.Credential, err = s.sealer.Open(id, cred.ciphertext, cred.nonce, cred.version); err != nil {
		return Admission{}, err
	}
	return a, nil
}

// Only a crossing notifies, so each threshold fires once.
func limitCrossing(before, after, limit int64) string {
	near := limit - limit/5 // 80%, without overflowing on large nano-USD limits
	switch {
	case before < limit && after >= limit:
		return "share_limit_reached"
	case before < near && after >= near:
		return "share_limit_near"
	}
	return ""
}

func notifyLimit(ctx context.Context, q storage.Querier, p shareParties, kind string) error {
	users, err := granteeUsers(ctx, q, p)
	if err != nil {
		return err
	}
	title := "Share limit almost used"
	if kind == "share_limit_reached" {
		title = "Share limit reached"
	}
	return notifyUsers(ctx, q, append([]string{p.lender}, users...), p.id, kind, title, "")
}

// Settle runs in the caller's accounting transaction. A nil cost is unresolved and adds nothing.
// stopInFlight reports that the USD cap is now spent, so the share's other in-flight requests
// must be cancelled; reaching request_limit never stops requests already admitted.
func Settle(ctx context.Context, tx pgx.Tx, shareID string, reservedNano int64, cost *accounting.Money) (stopInFlight bool, err error) {
	if !isID(shareID) {
		return false, ErrNotFound
	}
	var (
		p            shareParties
		status       string
		usdLimit     *int64
		requestLimit *int
		spent        int64
		requestsUsed int
	)
	err = tx.QueryRow(ctx, `SELECT s.lender_id::text, COALESCE(s.grantee_user_id::text, ''), COALESCE(s.grantee_group_id::text, ''),
			s.status, s.usd_limit_nano, s.request_limit, s.spent_nano, s.requests_used
		FROM shares s WHERE s.id = $1 FOR NO KEY UPDATE`, shareID).Scan(
		&p.lender, &p.user, &p.group, &status, &usdLimit, &requestLimit, &spent, &requestsUsed)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, ErrNotFound
	}
	if err != nil {
		return false, fmt.Errorf("resource: lock share: %w", err)
	}
	p.id = shareID

	newSpent := spent
	if cost != nil && cost.Nanos() > 0 {
		sum, err := accounting.FromNanos(spent).Add(*cost)
		if err != nil {
			return false, fmt.Errorf("resource: settle: %w", err)
		}
		newSpent = sum.Nanos()
	}
	var limit *accounting.Money
	if usdLimit != nil {
		l := accounting.FromNanos(*usdLimit)
		limit = &l
	}
	if (status == StatusActive || status == StatusScheduled) && limitsUsedUp(limit, requestLimit, newSpent, requestsUsed) {
		status = StatusExhausted
	}
	if _, err := tx.Exec(ctx, `UPDATE shares SET spent_nano = $2, reserved_nano = GREATEST(reserved_nano - $3, 0),
		status = $4, updated_at = now() WHERE id = $1`, shareID, newSpent, max(reservedNano, 0), status); err != nil {
		return false, fmt.Errorf("resource: settle: %w", err)
	}
	if usdLimit == nil {
		return false, nil
	}
	if note := limitCrossing(spent, newSpent, *usdLimit); note != "" {
		if err := notifyLimit(ctx, tx, p, note); err != nil {
			return false, err
		}
	}
	return newSpent >= *usdLimit, nil
}

// Release is for a request that never reached the upstream; it still counts against request_limit.
func (s *Service) Release(ctx context.Context, shareID string, reservedNano int64) error {
	if !isID(shareID) || reservedNano <= 0 {
		return nil
	}
	_, err := s.pool.Exec(ctx, `UPDATE shares SET reserved_nano = GREATEST(reserved_nano - $2, 0) WHERE id = $1`,
		shareID, reservedNano)
	if err != nil {
		return fmt.Errorf("resource: release reservation: %w", err)
	}
	return nil
}

// ResetReservations is safe only at startup of the single server instance, before serving.
func ResetReservations(ctx context.Context, q storage.Querier) error {
	if _, err := q.Exec(ctx, `UPDATE shares SET reserved_nano = 0 WHERE reserved_nano <> 0`); err != nil {
		return fmt.Errorf("resource: reset reservations: %w", err)
	}
	return nil
}

// StoppedShares is the proxy watchdog's check: the subset of shareIDs whose in-flight
// requests must be cancelled. Paused and request-limit-exhausted shares are not in it.
func (s *Service) StoppedShares(ctx context.Context, shareIDs []string) ([]string, error) {
	ids := slices.DeleteFunc(slices.Clone(shareIDs), func(id string) bool { return !isID(id) })
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT s.id::text FROM shares s JOIN providers p ON p.id = s.provider_id
		WHERE s.id = ANY($1::uuid[]) AND (s.status IN ('revoked', 'expired') OR s.ends_at <= $2
			OR p.deleted_at IS NOT NULL OR s.spent_nano >= s.usd_limit_nano)
		ORDER BY s.id`, ids, s.clock())
	if err != nil {
		return nil, fmt.Errorf("resource: stopped shares: %w", err)
	}
	stop, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("resource: stopped shares: %w", err)
	}
	return stop, nil
}

// Grant is one borrower's use of one share.
type Grant struct{ ShareID, BorrowerID string }

// StoppedGrants is the proxy watchdog's check. shares are those whose in-flight requests
// must all be cancelled: revoked, expired, past ends_at, USD-exhausted or of a deleted
// provider, but not paused or request-limit-exhausted. removed are the grants on a group
// share whose borrower is no longer a member of the group.
func (s *Service) StoppedGrants(ctx context.Context, grants []Grant) (shares []string, removed []Grant, err error) {
	var shareIDs, borrowerIDs []string
	for _, g := range grants {
		if isID(g.ShareID) && isID(g.BorrowerID) {
			shareIDs, borrowerIDs = append(shareIDs, g.ShareID), append(borrowerIDs, g.BorrowerID)
		}
	}
	if len(shareIDs) == 0 {
		return nil, nil, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT g.share_id::text, g.borrower_id::text, x.stopped
		FROM unnest($1::uuid[], $2::uuid[]) AS g(share_id, borrower_id)
		JOIN shares s ON s.id = g.share_id JOIN providers p ON p.id = s.provider_id
		CROSS JOIN LATERAL (SELECT s.status IN ('revoked', 'expired') OR s.ends_at <= $3
			OR p.deleted_at IS NOT NULL OR COALESCE(s.spent_nano >= s.usd_limit_nano, false) AS stopped) x
		WHERE x.stopped OR (s.grantee_group_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM group_members gm
			WHERE gm.group_id = s.grantee_group_id AND gm.user_id = g.borrower_id))
		ORDER BY 1, 2`, shareIDs, borrowerIDs, s.clock())
	if err != nil {
		return nil, nil, fmt.Errorf("resource: stopped grants: %w", err)
	}
	var g Grant
	var stopped bool
	_, err = pgx.ForEachRow(rows, []any{&g.ShareID, &g.BorrowerID, &stopped}, func() error {
		if stopped {
			shares = append(shares, g.ShareID)
		} else {
			removed = append(removed, g)
		}
		return nil
	})
	if err != nil {
		return nil, nil, fmt.Errorf("resource: stopped grants: %w", err)
	}
	return slices.Compact(shares), removed, nil
}

type UsableModel struct {
	ID         string // "<share_id>/<model>" or, for an own provider, "<provider_id>/<model>"
	ShareID    string
	ProviderID string
	Model      string
	OwnedBy    string // lender handle
}

func (s *Service) UsableModels(ctx context.Context, userID string) ([]UsableModel, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT '', p.id::text, m.model, u.handle FROM providers p
			JOIN provider_models m ON m.provider_id = p.id JOIN users u ON u.id = p.owner_id
		WHERE p.owner_id = $1 AND p.deleted_at IS NULL
		UNION ALL
		SELECT s.id::text, s.provider_id::text, sm.model, u.handle FROM shares s
			JOIN providers p ON p.id = s.provider_id JOIN share_models sm ON sm.share_id = s.id
			JOIN users u ON u.id = s.lender_id
		WHERE s.status IN ('active', 'scheduled') AND s.approval_mode = 'auto' AND s.starts_at <= $2 AND s.ends_at > $2
			AND p.deleted_at IS NULL AND s.lender_id <> $1 AND (
				(s.grantee_user_id = $1 AND EXISTS (SELECT 1 FROM friendships f
					WHERE f.user_a = least(s.lender_id, $1::uuid) AND f.user_b = greatest(s.lender_id, $1::uuid)))
				OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = s.grantee_group_id AND gm.user_id = $1))
		ORDER BY 1, 2, 3`, userID, s.clock())
	if err != nil {
		return nil, fmt.Errorf("resource: usable models: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (UsableModel, error) {
		var m UsableModel
		err := r.Scan(&m.ShareID, &m.ProviderID, &m.Model, &m.OwnedBy)
		m.ID = m.ProviderID + "/" + m.Model
		if m.ShareID != "" {
			m.ID = m.ShareID + "/" + m.Model
		}
		return m, err
	})
	if err != nil {
		return nil, fmt.Errorf("resource: usable models: %w", err)
	}
	return out, nil
}

func (s *Service) RunSweeper(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if err := s.sweep(ctx); err != nil && ctx.Err() == nil {
			slog.ErrorContext(ctx, "resource: share sweep failed", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (s *Service) sweep(ctx context.Context) error {
	var expired []string
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		now := s.clock()
		if _, err := tx.Exec(ctx, `UPDATE shares SET status = 'active', updated_at = $1
			WHERE status = 'scheduled' AND starts_at <= $1 AND ends_at > $1`, now); err != nil {
			return fmt.Errorf("resource: start shares: %w", err)
		}
		rows, err := tx.Query(ctx, `UPDATE shares s SET status = 'expired', updated_at = $1
			WHERE s.status NOT IN ('revoked', 'expired') AND s.ends_at <= $1
			RETURNING s.id::text, s.lender_id::text, COALESCE(s.grantee_user_id::text, ''), COALESCE(s.grantee_group_id::text, '')`, now)
		if err != nil {
			return fmt.Errorf("resource: expire shares: %w", err)
		}
		ended, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (shareParties, error) {
			var p shareParties
			return p, r.Scan(&p.id, &p.lender, &p.user, &p.group)
		})
		if err != nil {
			return fmt.Errorf("resource: expire shares: %w", err)
		}
		for _, p := range ended {
			users, err := granteeUsers(ctx, tx, p)
			if err != nil {
				return err
			}
			if err := notifyUsers(ctx, tx, append([]string{p.lender}, users...), p.id, "share_expired",
				"Share expired", ""); err != nil {
				return err
			}
			expired = append(expired, p.id)
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.sharesStopped(expired)
	return nil
}
