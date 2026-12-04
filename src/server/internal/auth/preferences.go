package auth

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
)

var themePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)

type preferences struct {
	Theme     *string    `json:"theme"`
	Mode      *string    `json:"mode"`
	Source    *string    `json:"source"`
	UpdatedAt *time.Time `json:"updated_at"`
}

func scanPreferences(row pgx.Row) (preferences, error) {
	var p preferences
	if err := row.Scan(&p.Theme, &p.Mode, &p.Source, &p.UpdatedAt); err != nil {
		return preferences{}, err
	}
	t := p.UpdatedAt.UTC()
	p.UpdatedAt = &t
	return p, nil
}

func (s *Service) getPreferences(ctx context.Context, userID string) (preferences, error) {
	p, err := scanPreferences(s.pool.QueryRow(ctx,
		`SELECT theme, mode, source, updated_at FROM user_preferences WHERE user_id = $1`, userID))
	if errors.Is(err, pgx.ErrNoRows) {
		return preferences{}, nil
	}
	if err != nil {
		return preferences{}, fmt.Errorf("auth: get preferences: %w", err)
	}
	return p, nil
}

func (s *Service) putPreferences(ctx context.Context, userID string, theme, mode, source *string) (preferences, error) {
	p, err := scanPreferences(s.pool.QueryRow(ctx, `INSERT INTO user_preferences (user_id, theme, mode, source, updated_at)
		VALUES ($1, $2, $3, $4, now())
		ON CONFLICT (user_id) DO UPDATE SET theme = EXCLUDED.theme, mode = EXCLUDED.mode, source = EXCLUDED.source,
			updated_at = EXCLUDED.updated_at
		RETURNING theme, mode, source, updated_at`, userID, theme, mode, source))
	if err != nil {
		return preferences{}, fmt.Errorf("auth: put preferences: %w", err)
	}
	return p, nil
}
