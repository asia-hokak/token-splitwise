package resource

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const defaultMaxOutputTokens = 4096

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
	LenderID        string
	GroupID         string
	Subscription    bool
	CredentialType  string // api_key or oauth
	Credential      []byte // decrypted: never log or persist it
	AccountID       []byte // decrypted chatgpt_codex account id, nil otherwise: never log or persist it
	CredentialNonce []byte // identifies the stored credential this admission read, for CredentialProblem
	WireAPI         string // the admitted model's wire API for opencode_go and github_copilot, "" otherwise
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
	if errors.Is(err, ErrCredentialExpired) {
		return Admission{ProviderID: a.ProviderID, CredentialNonce: a.CredentialNonce}, err // for CredentialProblem
	}
	if err != nil {
		return Admission{}, err
	}
	return a, nil
}

func effectiveMaxOutput(requested int, shareCap *int) int {
	n := defaultMaxOutputTokens
	if requested > 0 {
		n = requested
	}
	if shareCap != nil && *shareCap < n {
		n = *shareCap
	}
	return n
}

type credentialRow struct {
	ciphertext, nonce               []byte
	accountCiphertext, accountNonce []byte // nil unless the kind is chatgpt_codex
	version                         int
}

func (s *Service) admitShare(ctx context.Context, tx pgx.Tx, userID, id, model string, req AdmitRequest) (Admission, error) {
	var (
		p                        shareParties
		providerID, status, mode string
		kind, baseURL            string
		credentialType, wireAPI  string
		startsAt, endsAt         time.Time
		credentialExpiresAt      *time.Time
		usdLimit                 *int64
		requestLimit, maxOutput  *int
		spent, reserved          int64
		requestsUsed             int
		deleted, modelAllowed    bool
		subscription             bool
		cred                     credentialRow
	)
	err := tx.QueryRow(ctx, `SELECT s.provider_id::text, s.lender_id::text, COALESCE(s.grantee_user_id::text, ''),
			COALESCE(s.grantee_group_id::text, ''), s.status, s.approval_mode, s.starts_at, s.ends_at,
			s.usd_limit_nano, s.request_limit, s.max_output_tokens, s.spent_nano, s.reserved_nano, s.requests_used,
			p.kind, COALESCE(p.base_url, ''), p.deleted_at IS NOT NULL, p.subscription,
			p.credential_type, p.credential_expires_at, COALESCE(p.wire_apis ->> $2, ''),
			p.credential_ciphertext, p.credential_nonce, p.credential_account_id_ciphertext,
			p.credential_account_id_nonce, p.credential_key_version,
			EXISTS (SELECT 1 FROM share_models sm WHERE sm.share_id = s.id AND sm.model = $2)
		FROM shares s JOIN providers p ON p.id = s.provider_id WHERE s.id = $1 FOR NO KEY UPDATE OF s`, id, model).Scan(
		&providerID, &p.lender, &p.user, &p.group, &status, &mode, &startsAt, &endsAt,
		&usdLimit, &requestLimit, &maxOutput, &spent, &reserved, &requestsUsed,
		&kind, &baseURL, &deleted, &subscription, &credentialType, &credentialExpiresAt, &wireAPI,
		&cred.ciphertext, &cred.nonce, &cred.accountCiphertext, &cred.accountNonce, &cred.version, &modelAllowed)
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
	case deleted || status == statusRevoked || p.user != "" && !friends:
		return Admission{}, ErrShareRevoked
	case status == statusExpired:
		return Admission{}, ErrShareExpired
	case !now.Before(endsAt):
		return Admission{}, errPastEnd
	case status == statusPaused:
		return Admission{}, ErrSharePaused
	case status == statusExhausted:
		return Admission{}, ErrLimitExhausted
	case now.Before(startsAt):
		return Admission{}, &ShareScheduledError{StartsAt: startsAt}
	case mode == approvalAsk:
		return Admission{}, ErrShareRequiresApproval
	case !modelAllowed:
		return Admission{}, ErrModelNotAllowed
	case requestLimit != nil && requestsUsed >= *requestLimit:
		return Admission{}, ErrLimitExhausted
	case expired(credentialExpiresAt, now):
		return Admission{ProviderID: providerID, CredentialNonce: cred.nonce}, ErrCredentialExpired
	}

	a := Admission{ShareID: id, ProviderID: providerID, ProviderKind: kind, BaseURL: baseURL,
		LenderID: p.lender, GroupID: p.group, Subscription: subscription, CredentialType: credentialType,
		CredentialNonce: cred.nonce, WireAPI: wireAPI, MaxOutputTokens: effectiveMaxOutput(req.MaxOutputTokens, maxOutput)}
	if usdLimit != nil {
		outputCap, unbounded := a.MaxOutputTokens, false
		if kind == kindChatGPTCodex { // its upstream takes no output limit
			c, ok := s.capabilities(kind, model)
			outputCap, unbounded = int(c.MaxOutputTokens), !ok || c.MaxOutputTokens <= 0
		}
		var reserve accounting.Money
		priced := false
		if req.Estimate != nil {
			reserve, priced = req.Estimate(ctx, tx, kind, outputCap)
		}
		if !priced {
			return Admission{}, ErrPricingUnavailable
		}
		a.ReservedNano = max(reserve.Nanos(), 0)
		committed, err := accounting.FromNanos(spent).Add(accounting.FromNanos(reserved))
		if err != nil {
			return Admission{}, ErrLimitExhausted
		}
		if unbounded {
			a.ReservedNano = max(a.ReservedNano, *usdLimit-committed.Nanos())
		}
		if total, err := committed.Add(accounting.FromNanos(a.ReservedNano)); err != nil || total.Nanos() > *usdLimit {
			if committed.Nanos() >= *usdLimit {
				return Admission{}, ErrLimitExhausted
			}
			return Admission{}, ErrLimitCannotCover
		}
	}

	if status == statusScheduled {
		if err := startShares(ctx, tx, now, `s.id = $2`, id); err != nil {
			return Admission{}, err
		}
	}
	requestsUsed++
	newStatus := statusActive
	if requestLimit != nil && requestsUsed >= *requestLimit {
		newStatus = statusExhausted // this request still runs; the next one is refused
	}
	if _, err := tx.Exec(ctx, `UPDATE shares SET requests_used = $2, reserved_nano = reserved_nano + $3,
		status = $4, updated_at = $5 WHERE id = $1`, id, requestsUsed, a.ReservedNano, newStatus, now); err != nil {
		return Admission{}, fmt.Errorf("resource: reserve: %w", err)
	}
	if requestLimit != nil {
		if note := limitCrossing(int64(requestsUsed-1), int64(requestsUsed), int64(*requestLimit)); note != "" {
			if err := notifyLimit(ctx, tx, p, note, "request"); err != nil {
				return Admission{}, err
			}
		}
	}

	// Last, so a failure rolls back the reservation and the request count with the transaction.
	if a.Credential, a.AccountID, err = s.openCredential(ctx, providerID, cred); err != nil {
		return Admission{}, err
	}
	return a, nil
}

func expired(expiresAt *time.Time, now time.Time) bool {
	return expiresAt != nil && !now.Before(*expiresAt)
}

func (s *Service) admitOwn(ctx context.Context, tx pgx.Tx, userID, id, model string, req AdmitRequest) (Admission, error) {
	a := Admission{ProviderID: id, LenderID: userID, MaxOutputTokens: effectiveMaxOutput(req.MaxOutputTokens, nil)}
	var (
		cred         credentialRow
		expiresAt    *time.Time
		modelAllowed bool
	)
	err := tx.QueryRow(ctx, `SELECT p.kind, COALESCE(p.base_url, ''), p.subscription, p.credential_type,
			p.credential_expires_at, COALESCE(p.wire_apis ->> $3, ''), p.credential_ciphertext, p.credential_nonce,
			p.credential_account_id_ciphertext, p.credential_account_id_nonce, p.credential_key_version,
			EXISTS (SELECT 1 FROM provider_models m WHERE m.provider_id = p.id AND m.model = $3)
		FROM providers p WHERE p.id = $1 AND p.owner_id = $2 AND p.deleted_at IS NULL`, id, userID, model).Scan(
		&a.ProviderKind, &a.BaseURL, &a.Subscription, &a.CredentialType, &expiresAt, &a.WireAPI,
		&cred.ciphertext, &cred.nonce, &cred.accountCiphertext, &cred.accountNonce, &cred.version, &modelAllowed)
	if errors.Is(err, pgx.ErrNoRows) {
		return Admission{}, ErrNotFound
	}
	if err != nil {
		return Admission{}, fmt.Errorf("resource: find own provider: %w", err)
	}
	if !modelAllowed {
		return Admission{}, ErrModelNotAllowed
	}
	a.CredentialNonce = cred.nonce
	if expired(expiresAt, s.clock()) {
		return Admission{ProviderID: id, CredentialNonce: cred.nonce}, ErrCredentialExpired
	}
	if a.Credential, a.AccountID, err = s.openCredential(ctx, id, cred); err != nil {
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

func notifyLimit(ctx context.Context, q storage.Querier, p shareParties, kind, limit string) error {
	title, event := "Share limit almost used", "is close to its "+limit+" limit"
	if kind == "share_limit_reached" {
		title, event = "Share limit reached", "reached its "+limit+" limit"
	}
	return notifyLenderAndGrantees(ctx, q, p, kind, title, event)
}

// event completes a sentence whose subject is the share, such as "expired". The names are read
// here, not in the per-request admit and settle queries, because few requests send a notice.
func notifyLenderAndGrantees(ctx context.Context, q storage.Querier, p shareParties, kind, title, event string) error {
	if err := q.QueryRow(ctx, `SELECT `+shareNamesSQL+` FROM shares s WHERE s.id = $1`, p.id).Scan(p.names()...); err != nil {
		return fmt.Errorf("resource: read share names: %w", err)
	}
	lenderBody := fmt.Sprintf("%s's share of your %s %s.", p.userName, p.providerName, event)
	if p.user == "" {
		lenderBody = fmt.Sprintf("The share of your %s %s.", p.providerName, event)
	}
	if err := notifyUsers(ctx, q, []string{p.lender}, p.id, kind, title, lenderBody+inGroup(p.groupName)); err != nil {
		return err
	}
	return notifyGranteesNamingEnd(ctx, q, p, kind, title, func(until string) string {
		return fmt.Sprintf("Your share of %s from %s%s %s.", p.providerName, p.lenderName, until, event)
	})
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
	if (status == statusActive || status == statusScheduled) && limitsUsedUp(limit, requestLimit, newSpent, requestsUsed) {
		status = statusExhausted
	}
	if _, err := tx.Exec(ctx, `UPDATE shares SET spent_nano = $2, reserved_nano = GREATEST(reserved_nano - $3, 0),
		status = $4, updated_at = now() WHERE id = $1`, shareID, newSpent, max(reservedNano, 0), status); err != nil {
		return false, fmt.Errorf("resource: settle: %w", err)
	}
	if usdLimit == nil {
		return false, nil
	}
	if note := limitCrossing(spent, newSpent, *usdLimit); note != "" {
		if err := notifyLimit(ctx, tx, p, note, "USD"); err != nil {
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

// Grant is one borrower's use of one share.
type Grant struct{ ShareID, BorrowerID string }

// StoppedGrants is the proxy watchdog's check. stopped maps each share whose in-flight requests
// must be cancelled to ErrShareRevoked, ErrShareExpired or ErrLimitExhausted; paused and
// request-limited shares are not stopped. removed are group grants whose borrower left the group.
func (s *Service) StoppedGrants(ctx context.Context, grants []Grant) (stopped map[string]error, removed []Grant, err error) {
	var shareIDs, borrowerIDs []string
	for _, g := range grants {
		if isID(g.ShareID) && isID(g.BorrowerID) {
			shareIDs, borrowerIDs = append(shareIDs, g.ShareID), append(borrowerIDs, g.BorrowerID)
		}
	}
	if len(shareIDs) == 0 {
		return nil, nil, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT g.share_id::text, g.borrower_id::text, x.reason
		FROM unnest($1::uuid[], $2::uuid[]) AS g(share_id, borrower_id)
		JOIN shares s ON s.id = g.share_id JOIN providers p ON p.id = s.provider_id
		CROSS JOIN LATERAL (SELECT CASE
			WHEN s.status = 'revoked' OR p.deleted_at IS NOT NULL THEN 'revoked'
			WHEN s.status = 'expired' OR s.ends_at <= $3 THEN 'expired'
			WHEN s.spent_nano >= s.usd_limit_nano THEN 'exhausted' END AS reason) x
		WHERE x.reason IS NOT NULL OR (s.grantee_group_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM group_members gm
			WHERE gm.group_id = s.grantee_group_id AND gm.user_id = g.borrower_id))
		ORDER BY 1, 2`, shareIDs, borrowerIDs, s.clock())
	if err != nil {
		return nil, nil, fmt.Errorf("resource: stopped grants: %w", err)
	}
	reasons := map[string]error{"revoked": ErrShareRevoked, "expired": ErrShareExpired, "exhausted": ErrLimitExhausted}
	stopped = map[string]error{}
	var g Grant
	var reason *string
	_, err = pgx.ForEachRow(rows, []any{&g.ShareID, &g.BorrowerID, &reason}, func() error {
		if reason == nil {
			removed = append(removed, g)
		} else {
			stopped[g.ShareID] = reasons[*reason]
		}
		return nil
	})
	if err != nil {
		return nil, nil, fmt.Errorf("resource: stopped grants: %w", err)
	}
	return stopped, removed, nil
}

type UsableModel struct {
	ID                  string // "<share_id>/<model>" or, for an own provider, "<provider_id>/<model>"
	ShareID             string
	ProviderID          string
	ProviderKind        string
	Model               string
	WireAPI             string // as Admission.WireAPI
	OwnedBy             string // lender handle
	ProviderDisplayName string
	Own                 bool
	EndsAt              *time.Time        // nil for an own provider
	USDLimit            *accounting.Money // nil for an own provider or an uncapped share
}

const usableModelsSQL = `
	SELECT '', p.id::text, p.kind, m.model, COALESCE(p.wire_apis ->> m.model, ''), u.handle, p.display_name, true,
		NULL::timestamptz, NULL::bigint FROM providers p
		JOIN provider_models m ON m.provider_id = p.id JOIN users u ON u.id = p.owner_id
	WHERE p.owner_id = $1 AND p.deleted_at IS NULL
	UNION ALL
	SELECT s.id::text, s.provider_id::text, p.kind, sm.model, COALESCE(p.wire_apis ->> sm.model, ''), u.handle,
		p.display_name, false, s.ends_at, s.usd_limit_nano
	FROM (
		SELECT s.* FROM shares s WHERE s.grantee_user_id = $1 AND EXISTS (SELECT 1 FROM friendships f
			WHERE f.user_a = least(s.lender_id, $1::uuid) AND f.user_b = greatest(s.lender_id, $1::uuid))
		UNION ALL
		SELECT s.* FROM group_members gm JOIN shares s ON s.grantee_group_id = gm.group_id WHERE gm.user_id = $1
	) s
		JOIN providers p ON p.id = s.provider_id JOIN share_models sm ON sm.share_id = s.id
		JOIN users u ON u.id = s.lender_id
	WHERE s.status IN ('active', 'scheduled') AND s.approval_mode = 'auto' AND s.starts_at <= $2 AND s.ends_at > $2
		AND p.deleted_at IS NULL AND s.lender_id <> $1
	ORDER BY 1, 2, 4`

func (s *Service) UsableModels(ctx context.Context, userID string) ([]UsableModel, error) {
	rows, err := s.pool.Query(ctx, usableModelsSQL, userID, s.clock())
	if err != nil {
		return nil, fmt.Errorf("resource: usable models: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (UsableModel, error) {
		var m UsableModel
		var limit *int64
		err := r.Scan(&m.ShareID, &m.ProviderID, &m.ProviderKind, &m.Model, &m.WireAPI, &m.OwnedBy, &m.ProviderDisplayName, &m.Own,
			&m.EndsAt, &limit)
		if limit != nil {
			usd := accounting.FromNanos(*limit)
			m.USDLimit = &usd
		}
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
		// One lock pass in id order for both updates, as in revokeRows.
		rows, err := tx.Query(ctx, `SELECT s.id::text FROM shares s WHERE s.status NOT IN ('revoked', 'expired')
			AND (s.ends_at <= $1 OR s.status = 'scheduled' AND s.starts_at <= $1) ORDER BY s.id FOR NO KEY UPDATE`, now)
		if err != nil {
			return fmt.Errorf("resource: lock due shares: %w", err)
		}
		due, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return fmt.Errorf("resource: lock due shares: %w", err)
		}
		if err := startShares(ctx, tx, now, `s.id = ANY($2::uuid[])`, due); err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `UPDATE shares s SET status = 'expired', updated_at = $1
			WHERE s.status NOT IN ('revoked', 'expired') AND s.ends_at <= $1 AND s.id = ANY($2::uuid[])
			RETURNING s.id::text, s.lender_id::text, COALESCE(s.grantee_user_id::text, ''), COALESCE(s.grantee_group_id::text, '')`, now, due)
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
			if err := notifyLenderAndGrantees(ctx, tx, p, "share_expired", "Share expired", "expired"); err != nil {
				return err
			}
			expired = append(expired, p.id)
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.sharesStopped(expired, ErrShareExpired)
	return nil
}
