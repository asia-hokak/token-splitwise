package resource

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const (
	KindAnthropic        = "anthropic"
	KindOpenAI           = "openai"
	KindOpenAICompatible = "openai_compatible"

	VisibilityPrivate = "private"
	VisibilityFriends = "friends"
	VisibilityGroups  = "groups"
)

const (
	maxModels         = 100
	maxModelLength    = 128
	maxVisibleGroups  = 100
	maxCredentialSize = 4096
	maxDisplayName    = 64
)

// Provider never carries the credential.
type Provider struct {
	ID              string
	OwnerID         string
	Kind            string
	DisplayName     string
	BaseURL         string // "" unless Kind is openai_compatible
	Models          []string
	Visibility      string
	VisibleGroupIDs []string
	CredentialSet   bool
	CreatedAt       time.Time
}

type ProviderCreate struct {
	Kind            string
	DisplayName     string
	BaseURL         string // required for openai_compatible, ignored otherwise
	Credential      string
	Models          []string
	Visibility      string
	VisibleGroupIDs []string
}

type ProviderUpdate struct {
	DisplayName     *string
	Credential      *string
	Models          []string // nil = unchanged
	Visibility      *string
	VisibleGroupIDs []string // nil = unchanged
}

const providerColumns = `p.id, p.owner_id, p.kind, p.display_name, COALESCE(p.base_url, ''), p.visibility,
	octet_length(p.credential_ciphertext) > 0, p.created_at,
	ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id ORDER BY m.model),
	ARRAY(SELECT v.group_id::text FROM provider_visible_groups v WHERE v.provider_id = p.id ORDER BY v.group_id)`

func (s *Service) scanProvider(row pgx.Row) (Provider, error) {
	var p Provider
	err := row.Scan(&p.ID, &p.OwnerID, &p.Kind, &p.DisplayName, &p.BaseURL, &p.Visibility,
		&p.CredentialSet, &p.CreatedAt, &p.Models, &p.VisibleGroupIDs)
	p.CredentialSet = p.CredentialSet && !s.isUnreadable(p.ID)
	return p, err
}

func validDisplayName(s string) bool {
	n := utf8.RuneCountInString(s)
	return utf8.ValidString(s) && n >= 1 && n <= maxDisplayName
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
		if n := utf8.RuneCountInString(m); m == "" || n > maxModelLength || !utf8.ValidString(m) {
			f.add("models", fmt.Sprintf("each model must be 1 to %d characters", maxModelLength))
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
	case VisibilityPrivate, VisibilityFriends:
		if len(groupIDs) > 0 {
			f.add("visible_group_ids", "allowed only when visibility is groups")
		}
		return nil
	case VisibilityGroups:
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
		return &ValidationError{Fields: map[string]string{"visible_group_ids": "must be groups you belong to"}}
	}
	return nil
}

func (s *Service) checkBaseURL(ctx context.Context, f fieldErrors, kind, raw string) string {
	if len(raw) > maxBaseURLLength {
		f.add("base_url", fmt.Sprintf("must be at most %d characters", maxBaseURLLength))
		return ""
	}
	if kind != KindOpenAICompatible {
		return ""
	}
	if raw == "" {
		f.add("base_url", "required for openai_compatible")
		return ""
	}
	u, err := s.guard.ValidateBaseURL(ctx, raw)
	if err != nil {
		f.add("base_url", err.Error()) // never echoes the input
		return ""
	}
	return u
}

// CreateProvider generates the id before the insert because it is the credential's AAD.
func (s *Service) CreateProvider(ctx context.Context, ownerID string, in ProviderCreate) (Provider, error) {
	f := fieldErrors{}
	switch in.Kind {
	case KindAnthropic, KindOpenAI, KindOpenAICompatible:
	default:
		f.add("kind", "must be anthropic, openai or openai_compatible")
	}
	if !validDisplayName(in.DisplayName) {
		f.add("display_name", "must be 1 to 64 characters")
	}
	if !validCredential(in.Credential) {
		f.add("credential", "must be 1 to 4096 characters")
	}
	checkModels(f, in.Models)
	groups := checkVisibility(f, in.Visibility, in.VisibleGroupIDs)
	baseURL := s.checkBaseURL(ctx, f, in.Kind, in.BaseURL) // DNS happens outside the transaction
	if err := f.err(); err != nil {
		return Provider{}, err
	}

	var id string
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		if err := checkOwnGroups(ctx, tx, ownerID, groups); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT uuidv7()::text`).Scan(&id); err != nil {
			return fmt.Errorf("resource: new provider id: %w", err)
		}
		ct, nonce, version, err := s.sealer.Seal(id, []byte(in.Credential))
		if err != nil {
			return err
		}
		now := s.clock()
		if _, err := tx.Exec(ctx, `INSERT INTO providers (id, owner_id, kind, display_name, base_url,
				credential_ciphertext, credential_nonce, credential_key_version, visibility, created_at, updated_at)
			VALUES ($1, $2, $3, $4, NULLIF($5, ''), $6, $7, $8, $9, $10, $10)`,
			id, ownerID, in.Kind, in.DisplayName, baseURL, ct, nonce, version, in.Visibility, now); err != nil {
			return fmt.Errorf("resource: insert provider: %w", err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO provider_models (provider_id, model) SELECT $1, unnest($2::text[])`,
			id, in.Models); err != nil {
			return fmt.Errorf("resource: insert provider models: %w", err)
		}
		return setVisibleGroups(ctx, tx, id, groups)
	})
	if err != nil {
		return Provider{}, err
	}
	return s.GetProvider(ctx, ownerID, id)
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

func (s *Service) GetProvider(ctx context.Context, ownerID, id string) (Provider, error) {
	if !isID(id) {
		return Provider{}, ErrNotFound
	}
	p, err := s.scanProvider(s.pool.QueryRow(ctx, `SELECT `+providerColumns+` FROM providers p
		WHERE p.id = $1 AND p.owner_id = $2 AND p.deleted_at IS NULL`, id, ownerID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Provider{}, ErrNotFound
	}
	if err != nil {
		return Provider{}, fmt.Errorf("resource: get provider: %w", err)
	}
	return p, nil
}

func (s *Service) ListProviders(ctx context.Context, ownerID string, limit int, cursor string) ([]Provider, error) {
	after, n := pageArgs(limit, cursor)
	rows, err := s.pool.Query(ctx, `SELECT `+providerColumns+` FROM providers p
		WHERE p.owner_id = $1 AND p.deleted_at IS NULL AND ($2::uuid IS NULL OR p.id < $2::uuid)
		ORDER BY p.id DESC LIMIT $3`, ownerID, after, n)
	if err != nil {
		return nil, fmt.Errorf("resource: list providers: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Provider, error) { return s.scanProvider(r) })
	if err != nil {
		return nil, fmt.Errorf("resource: list providers: %w", err)
	}
	return out, nil
}

// UpdateProvider refuses to remove a model that a non-terminal share still grants.
func (s *Service) UpdateProvider(ctx context.Context, ownerID, id string, in ProviderUpdate) (Provider, error) {
	if !isID(id) {
		return Provider{}, ErrNotFound
	}
	f := fieldErrors{}
	if in.DisplayName != nil && !validDisplayName(*in.DisplayName) {
		f.add("display_name", "must be 1 to 64 characters")
	}
	if in.Credential != nil && !validCredential(*in.Credential) {
		f.add("credential", "must be 1 to 4096 characters")
	}
	if in.Models != nil {
		checkModels(f, in.Models)
	}
	if err := f.err(); err != nil {
		return Provider{}, err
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
		if groupIDs == nil && visibility == VisibilityGroups && cur.Visibility == VisibilityGroups {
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
			ct, nonce, version, err := s.sealer.Seal(id, []byte(*in.Credential))
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE providers SET credential_ciphertext = $2, credential_nonce = $3,
				credential_key_version = $4 WHERE id = $1`, id, ct, nonce, version); err != nil {
				return fmt.Errorf("resource: update credential: %w", err)
			}
		}
		displayName := cur.DisplayName
		if in.DisplayName != nil {
			displayName = *in.DisplayName
		}
		if _, err := tx.Exec(ctx, `UPDATE providers SET display_name = $2, visibility = $3, updated_at = $4
			WHERE id = $1`, id, displayName, visibility, s.clock()); err != nil {
			return fmt.Errorf("resource: update provider: %w", err)
		}
		return setVisibleGroups(ctx, tx, id, groups)
	})
	if err != nil {
		return Provider{}, err
	}
	if in.Credential != nil {
		s.forgetUnreadable(id)
	}
	return s.GetProvider(ctx, ownerID, id)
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

func (s *Service) DeleteProvider(ctx context.Context, ownerID, id string) error {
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
			"Share revoked", "The provider behind this share was deleted.")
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
	rows, err := tx.Query(ctx, `UPDATE share_requests SET status = 'declined', updated_at = now()
		WHERE provider_id = $1 AND status IN ('pending', 'countered') RETURNING id::text, requester_id::text`, providerID)
	if err != nil {
		return fmt.Errorf("resource: decline open requests: %w", err)
	}
	type req struct{ id, requester string }
	reqs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (req, error) {
		var q req
		return q, r.Scan(&q.id, &q.requester)
	})
	if err != nil {
		return fmt.Errorf("resource: decline open requests: %w", err)
	}
	for _, q := range reqs {
		if err := storage.InsertNotification(ctx, tx, storage.Notification{
			UserID: q.requester, Kind: "share_request_decided", Title: "Share request declined",
			Body: "The provider you asked for was deleted.", SubjectType: "share_request", SubjectID: q.id,
		}); err != nil {
			return err
		}
	}
	return nil
}
