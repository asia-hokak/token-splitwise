package resource

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const (
	kindAnthropic        = "anthropic"
	kindOpenAI           = "openai"
	kindOpenAICompatible = "openai_compatible"

	visibilityPrivate = "private"
	visibilityFriends = "friends"
	visibilityGroups  = "groups"
)

const (
	maxModels         = 100
	maxModelLength    = 128
	maxVisibleGroups  = 100
	maxCredentialSize = 4096
	maxDisplayName    = 64
)

// provider never carries the credential.
type provider struct {
	ID              string
	OwnerID         string
	Kind            string
	DisplayName     string
	BaseURL         string // "" unless Kind is openai_compatible
	Models          []string
	Visibility      string
	VisibleGroupIDs []string
	Subscription    bool
	CredentialSet   bool
	CreatedAt       time.Time
}

type providerCreate struct {
	Kind            string
	DisplayName     string
	BaseURL         string // required for openai_compatible, ignored otherwise
	Credential      string
	Models          []string
	Visibility      string
	VisibleGroupIDs []string
	Subscription    bool
}

type providerUpdate struct {
	DisplayName     *string
	Credential      *string
	Models          []string // nil = unchanged
	Visibility      *string
	VisibleGroupIDs []string // nil = unchanged
	Subscription    *bool
}

const providerColumns = `p.id, p.owner_id, p.kind, p.display_name, COALESCE(p.base_url, ''), p.visibility,
	p.subscription, octet_length(p.credential_ciphertext) > 0, p.created_at,
	ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id ORDER BY m.model),
	ARRAY(SELECT v.group_id::text FROM provider_visible_groups v WHERE v.provider_id = p.id ORDER BY v.group_id)`

func (s *Service) scanProvider(row pgx.Row) (provider, error) {
	var p provider
	err := row.Scan(&p.ID, &p.OwnerID, &p.Kind, &p.DisplayName, &p.BaseURL, &p.Visibility,
		&p.Subscription, &p.CredentialSet, &p.CreatedAt, &p.Models, &p.VisibleGroupIDs)
	p.CredentialSet = p.CredentialSet && !s.isUnreadable(p.ID)
	return p, err
}

func validDisplayName(s string) bool {
	return utf8.ValidString(s) && strings.TrimSpace(s) != "" && utf8.RuneCountInString(s) <= maxDisplayName
}

func validCredential(s string) bool {
	return s != "" && utf8.ValidString(s) && utf8.RuneCountInString(s) <= maxCredentialSize
}

func checkModels(f fieldErrors, models []string) {
	if len(models) < 1 || len(models) > maxModels {
		f.add("models", fmt.Sprintf("must list 1 to %d models", maxModels))
		return
	}
	seen := make(map[string]bool, len(models))
	for _, m := range models {
		if strings.TrimSpace(m) == "" || utf8.RuneCountInString(m) > maxModelLength || !utf8.ValidString(m) {
			f.add("models", fmt.Sprintf("each model must not be blank and at most %d characters", maxModelLength))
			return
		}
		if seen[m] {
			f.add("models", "must not contain duplicates")
			return
		}
		seen[m] = true
	}
}

func checkVisibility(f fieldErrors, visibility string, groupIDs []string) []string {
	switch visibility {
	case visibilityPrivate, visibilityFriends:
		if len(groupIDs) > 0 {
			f.add("visible_group_ids", "allowed only when visibility is groups")
		}
		return nil
	case visibilityGroups:
		if len(groupIDs) == 0 {
			f.add("visible_group_ids", "required when visibility is groups")
			return nil
		}
		if len(groupIDs) > maxVisibleGroups {
			f.add("visible_group_ids", fmt.Sprintf("must list at most %d groups", maxVisibleGroups))
			return nil
		}
		out := make([]string, 0, len(groupIDs))
		for _, id := range groupIDs {
			if !isID(id) {
				f.add("visible_group_ids", "must be group ids")
				return nil
			}
			if !slices.Contains(out, id) {
				out = append(out, id)
			}
		}
		return out
	default:
		f.add("visibility", "must be private, friends or groups")
		return nil
	}
}

func checkOwnGroups(ctx context.Context, q storage.Querier, ownerID string, groupIDs []string) error {
	if len(groupIDs) == 0 {
		return nil
	}
	var n int
	if err := q.QueryRow(ctx, `SELECT count(*) FROM group_members WHERE user_id = $1 AND group_id = ANY($2::uuid[])`,
		ownerID, groupIDs).Scan(&n); err != nil {
		return fmt.Errorf("resource: check visible groups: %w", err)
	}
	if n != len(groupIDs) {
		return &validationError{Fields: map[string]string{"visible_group_ids": "must be groups you belong to"}}
	}
	return nil
}

func (s *Service) checkBaseURL(ctx context.Context, f fieldErrors, kind, raw string) string {
	if len(raw) > maxBaseURLLength {
		f.add("base_url", fmt.Sprintf("must be at most %d characters", maxBaseURLLength))
		return ""
	}
	if kind != kindOpenAICompatible {
		return ""
	}
	if raw == "" {
		f.add("base_url", "required for openai_compatible")
		return ""
	}
	u, err := s.guard.validateBaseURL(ctx, raw)
	if err != nil {
		f.add("base_url", err.Error()) // never echoes the input
		return ""
	}
	return u
}

// createProvider generates the id before the insert because it is the credential's AAD.
func (s *Service) createProvider(ctx context.Context, ownerID string, in providerCreate) (provider, error) {
	f := fieldErrors{}
	switch in.Kind {
	case kindAnthropic, kindOpenAI, kindOpenAICompatible:
	default:
		f.add("kind", "must be anthropic, openai or openai_compatible")
	}
	if !validDisplayName(in.DisplayName) {
		f.add("display_name", "must not be blank and at most 64 characters")
	}
	if !validCredential(in.Credential) {
		f.add("credential", "must be 1 to 4096 characters")
	}
	checkModels(f, in.Models)
	groups := checkVisibility(f, in.Visibility, in.VisibleGroupIDs)
	baseURL := s.checkBaseURL(ctx, f, in.Kind, in.BaseURL) // DNS happens outside the transaction
	if err := f.err(); err != nil {
		return provider{}, err
	}

	var id string
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		if err := checkOwnGroups(ctx, tx, ownerID, groups); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT uuidv7()::text`).Scan(&id); err != nil {
			return fmt.Errorf("resource: new provider id: %w", err)
		}
		ct, nonce, version, err := s.sealer.seal(id, []byte(in.Credential))
		if err != nil {
			return err
		}
		now := s.clock()
		if _, err := tx.Exec(ctx, `INSERT INTO providers (id, owner_id, kind, display_name, base_url,
				credential_ciphertext, credential_nonce, credential_key_version, visibility, subscription, created_at, updated_at)
			VALUES ($1, $2, $3, $4, NULLIF($5, ''), $6, $7, $8, $9, $10, $11, $11)`,
			id, ownerID, in.Kind, in.DisplayName, baseURL, ct, nonce, version, in.Visibility, in.Subscription, now); err != nil {
			return fmt.Errorf("resource: insert provider: %w", err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO provider_models (provider_id, model) SELECT $1, unnest($2::text[])`,
			id, in.Models); err != nil {
			return fmt.Errorf("resource: insert provider models: %w", err)
		}
		return setVisibleGroups(ctx, tx, id, groups)
	})
	if err != nil {
		return provider{}, err
	}
	return s.getProvider(ctx, ownerID, id)
}

func setVisibleGroups(ctx context.Context, tx pgx.Tx, providerID string, groupIDs []string) error {
	if _, err := tx.Exec(ctx, `DELETE FROM provider_visible_groups WHERE provider_id = $1`, providerID); err != nil {
		return fmt.Errorf("resource: clear visible groups: %w", err)
	}
	if len(groupIDs) == 0 {
		return nil
	}
	if _, err := tx.Exec(ctx, `INSERT INTO provider_visible_groups (provider_id, group_id)
		SELECT $1, unnest($2::uuid[])`, providerID, groupIDs); err != nil {
		return fmt.Errorf("resource: insert visible groups: %w", err)
	}
	return nil
}

func (s *Service) getProvider(ctx context.Context, ownerID, id string) (provider, error) {
	if !isID(id) {
		return provider{}, ErrNotFound
	}
	p, err := s.scanProvider(s.pool.QueryRow(ctx, `SELECT `+providerColumns+` FROM providers p
		WHERE p.id = $1 AND p.owner_id = $2 AND p.deleted_at IS NULL`, id, ownerID))
	if errors.Is(err, pgx.ErrNoRows) {
		return provider{}, ErrNotFound
	}
	if err != nil {
		return provider{}, fmt.Errorf("resource: get provider: %w", err)
	}
	return p, nil
}

func (s *Service) listProviders(ctx context.Context, ownerID string, limit int, cursor string) ([]provider, error) {
	after, err := api.CursorArg(cursor)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+providerColumns+` FROM providers p
		WHERE p.owner_id = $1 AND p.deleted_at IS NULL AND ($2::uuid IS NULL OR p.id < $2::uuid)
		ORDER BY p.id DESC LIMIT $3`, ownerID, after, limit+1)
	if err != nil {
		return nil, fmt.Errorf("resource: list providers: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (provider, error) { return s.scanProvider(r) })
	if err != nil {
		return nil, fmt.Errorf("resource: list providers: %w", err)
	}
	return out, nil
}

// updateProvider refuses to remove a model that a non-terminal share still grants.
func (s *Service) updateProvider(ctx context.Context, ownerID, id string, in providerUpdate) (provider, error) {
	if !isID(id) {
		return provider{}, ErrNotFound
	}
	f := fieldErrors{}
	if in.DisplayName != nil && !validDisplayName(*in.DisplayName) {
		f.add("display_name", "must not be blank and at most 64 characters")
	}
	if in.Credential != nil && !validCredential(*in.Credential) {
		f.add("credential", "must be 1 to 4096 characters")
	}
	if in.Models != nil {
		checkModels(f, in.Models)
	}
	if err := f.err(); err != nil {
		return provider{}, err
	}

	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		cur, err := s.scanProvider(tx.QueryRow(ctx, `SELECT `+providerColumns+` FROM providers p
			WHERE p.id = $1 AND p.owner_id = $2 AND p.deleted_at IS NULL FOR NO KEY UPDATE`, id, ownerID))
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("resource: lock provider: %w", err)
		}

		visibility, groupIDs := cur.Visibility, in.VisibleGroupIDs
		if in.Visibility != nil {
			visibility = *in.Visibility
		}
		if groupIDs == nil && visibility == visibilityGroups && cur.Visibility == visibilityGroups {
			groupIDs = cur.VisibleGroupIDs
		}
		groups := checkVisibility(f, visibility, groupIDs)
		if err := f.err(); err != nil {
			return err
		}
		if err := checkOwnGroups(ctx, tx, ownerID, groups); err != nil {
			return err
		}

		if in.Models != nil {
			if err := replaceProviderModels(ctx, tx, id, cur.Models, in.Models); err != nil {
				return err
			}
		}
		if in.Credential != nil {
			ct, nonce, version, err := s.sealer.seal(id, []byte(*in.Credential))
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE providers SET credential_ciphertext = $2, credential_nonce = $3,
				credential_key_version = $4, credential_problem_notified = false WHERE id = $1`, id, ct, nonce, version); err != nil {
				return fmt.Errorf("resource: update credential: %w", err)
			}
		}
		displayName, subscription := cur.DisplayName, cur.Subscription
		if in.DisplayName != nil {
			displayName = *in.DisplayName
		}
		if in.Subscription != nil {
			subscription = *in.Subscription
		}
		if _, err := tx.Exec(ctx, `UPDATE providers SET display_name = $2, visibility = $3, subscription = $4, updated_at = $5
			WHERE id = $1`, id, displayName, visibility, subscription, s.clock()); err != nil {
			return fmt.Errorf("resource: update provider: %w", err)
		}
		return setVisibleGroups(ctx, tx, id, groups)
	})
	if err != nil {
		return provider{}, err
	}
	if in.Credential != nil {
		s.forgetUnreadable(id)
	}
	return s.getProvider(ctx, ownerID, id)
}

func replaceProviderModels(ctx context.Context, tx pgx.Tx, providerID string, old, next []string) error {
	var removed []string
	for _, m := range old {
		if !slices.Contains(next, m) {
			removed = append(removed, m)
		}
	}
	if len(removed) > 0 {
		var inUse bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM share_models sm JOIN shares s ON s.id = sm.share_id
			WHERE s.provider_id = $1 AND s.status NOT IN ('revoked', 'expired') AND sm.model = ANY($2::text[]))`,
			providerID, removed).Scan(&inUse); err != nil {
			return fmt.Errorf("resource: check models in use: %w", err)
		}
		if inUse {
			return conflict("A share still grants a model you are removing; revoke or change that share first.")
		}
		if _, err := tx.Exec(ctx, `DELETE FROM provider_models WHERE provider_id = $1 AND model = ANY($2::text[])`,
			providerID, removed); err != nil {
			return fmt.Errorf("resource: delete provider models: %w", err)
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO provider_models (provider_id, model) SELECT $1, unnest($2::text[])
		ON CONFLICT DO NOTHING`, providerID, next); err != nil {
		return fmt.Errorf("resource: insert provider models: %w", err)
	}
	return nil
}

func (s *Service) deleteProvider(ctx context.Context, ownerID, id string) error {
	if !isID(id) {
		return ErrNotFound
	}
	var stopped []string
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		now := s.clock()
		// One zero byte satisfies the non-empty checks and can never be opened.
		tag, err := tx.Exec(ctx, `UPDATE providers SET deleted_at = $3, updated_at = $3,
				credential_ciphertext = '\x00', credential_nonce = '\x00'
			WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL`, id, ownerID, now)
		if err != nil {
			return fmt.Errorf("resource: delete provider: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		stopped, err = s.revokeShares(ctx, tx, `provider_id = $1`, []any{id},
			"%s deleted %s, so your share of it ended.")
		if err != nil {
			return err
		}
		return declineOpenRequests(ctx, tx, id)
	})
	if err != nil {
		return err
	}
	s.forgetUnreadable(id)
	s.sharesStopped(stopped, ErrShareRevoked)
	return nil
}

func declineOpenRequests(ctx context.Context, tx pgx.Tx, providerID string) error {
	rows, err := tx.Query(ctx, `UPDATE share_requests r SET status = 'declined', updated_at = now()
		WHERE r.provider_id = $1 AND r.status IN ('pending', 'countered')
		RETURNING r.id::text, r.requester_id::text,
			(SELECT u.display_name FROM users u WHERE u.id = r.owner_id),
			(SELECT p.display_name FROM providers p WHERE p.id = r.provider_id),
			COALESCE((SELECT g.name FROM groups g WHERE g.id = r.group_id), '')`, providerID)
	if err != nil {
		return fmt.Errorf("resource: decline open requests: %w", err)
	}
	type req struct{ id, requester, ownerName, providerName, groupName string }
	reqs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (req, error) {
		var q req
		return q, r.Scan(&q.id, &q.requester, &q.ownerName, &q.providerName, &q.groupName)
	})
	if err != nil {
		return fmt.Errorf("resource: decline open requests: %w", err)
	}
	for _, q := range reqs {
		body := fmt.Sprintf("%s deleted %s, so your request for it was declined.", q.ownerName, q.providerName)
		if q.groupName != "" {
			body += requestGroupSentence(q.groupName)
		}
		if err := storage.InsertNotification(ctx, tx, storage.Notification{
			UserID: q.requester, Kind: "share_request_decided", Title: "Share request declined",
			Body: body, SubjectType: "share_request", SubjectID: q.id,
		}); err != nil {
			return err
		}
	}
	return nil
}

// CredentialProblem tells the provider's owner that its credential was refused (expired=false) or
// has expired, once per credential: only a PATCH that sets the credential re-arms it.
func (s *Service) CredentialProblem(ctx context.Context, providerID string, expired bool) error {
	if !isID(providerID) {
		return ErrNotFound
	}
	return storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var ownerID, name string
		err := tx.QueryRow(ctx, `UPDATE providers SET credential_problem_notified = true
			WHERE id = $1 AND deleted_at IS NULL AND NOT credential_problem_notified
			RETURNING owner_id::text, display_name`, providerID).Scan(&ownerID, &name)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("resource: arm credential notice: %w", err)
		}
		body := name + " refused its stored credential. Re-enter or reconnect it."
		if expired {
			body = name + "'s sign-in expired. Open OpenCode to renew it."
		}
		// No subject: the contract's notification subjects do not include providers.
		return storage.InsertNotification(ctx, tx, storage.Notification{
			UserID: ownerID, Kind: "provider_credential_problem", Title: "Provider needs attention", Body: body,
		})
	})
}
