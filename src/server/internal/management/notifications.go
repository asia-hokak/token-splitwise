package management

import (
	"context"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type notification struct {
	ID        string            `json:"id"`
	Kind      string            `json:"kind"`
	Title     string            `json:"title"`
	Body      string            `json:"body"`
	Subject   *notificationSubj `json:"subject,omitempty"`
	CreatedAt time.Time         `json:"created_at"`
	ReadAt    *time.Time        `json:"read_at,omitempty"`
}

type notificationSubj struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

const notificationColumns = `id::text, kind, title, body, subject_type, subject_id::text, created_at, read_at`

func scanNotifications(rows pgx.Rows) ([]notification, error) {
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (notification, error) {
		var n notification
		var subjType, subjID *string
		if err := row.Scan(&n.ID, &n.Kind, &n.Title, &n.Body, &subjType, &subjID, &n.CreatedAt, &n.ReadAt); err != nil {
			return n, err
		}
		if subjType != nil && subjID != nil {
			n.Subject = &notificationSubj{Type: *subjType, ID: *subjID}
		}
		n.CreatedAt = n.CreatedAt.UTC()
		if n.ReadAt != nil {
			t := n.ReadAt.UTC()
			n.ReadAt = &t
		}
		return n, nil
	})
}

func notificationsAfter(ctx context.Context, pool *pgxpool.Pool, userID, after string, limit int) ([]notification, error) {
	rows, err := pool.Query(ctx, `SELECT `+notificationColumns+` FROM notifications
		WHERE user_id = $1 AND id > $2::uuid ORDER BY id LIMIT $3`, userID, after, limit)
	if err != nil {
		return nil, err
	}
	return scanNotifications(rows)
}

func notificationRoutes(pool *pgxpool.Pool) []api.Route {
	return []api.Route{
		{Pattern: "GET /notifications", Auth: api.Session, Handler: func(w http.ResponseWriter, r *http.Request) {
			unread := false
			switch r.URL.Query().Get("unread") {
			case "", "false":
			case "true":
				unread = true
			default:
				api.Validation(w, map[string]string{"unread": "must be true or false"})
				return
			}
			page, ok := api.ParsePage(w, r)
			if !ok {
				return
			}
			var cursor any
			if page.Cursor != "" {
				cursor = page.Cursor
			}
			rows, err := pool.Query(r.Context(), `SELECT `+notificationColumns+` FROM notifications
				WHERE user_id = $1 AND ($2::uuid IS NULL OR id < $2::uuid) AND (NOT $3 OR read_at IS NULL)
				ORDER BY id DESC LIMIT $4`, api.UserID(r.Context()), cursor, unread, page.Limit+1)
			if err != nil {
				api.Internal(w, r, err)
				return
			}
			items, err := scanNotifications(rows)
			if err != nil {
				api.Internal(w, r, err)
				return
			}
			api.WriteJSON(w, http.StatusOK, api.NewPage(items, page.Limit, func(n notification) string { return n.ID }))
		}},
		{Pattern: "POST /notifications/read", Auth: api.Session, Handler: func(w http.ResponseWriter, r *http.Request) {
			var body struct {
				IDs []string `json:"ids"`
			}
			if !api.Decode(w, r, &body) {
				return
			}
			if len(body.IDs) < 1 || len(body.IDs) > 200 {
				api.Validation(w, map[string]string{"ids": "must contain 1 to 200 ids"})
				return
			}
			ids := make([]string, 0, len(body.IDs))
			for _, raw := range body.IDs {
				if !api.ValidID(raw) {
					api.Validation(w, map[string]string{"ids": "every id must be 1 to 64 letters, digits, _ or -"})
					return
				}
				// A valid Id that is not a UUID is no one's notification; dropped here so it
				// never reaches the ::uuid cast.
				if id, ok := api.ParseID(raw); ok {
					ids = append(ids, id)
				}
			}
			// Scoped by user: ids the caller does not own match nothing and are ignored.
			if _, err := pool.Exec(r.Context(), `UPDATE notifications SET read_at = now()
				WHERE user_id = $1 AND id = ANY($2::uuid[]) AND read_at IS NULL`,
				api.UserID(r.Context()), ids); err != nil {
				api.Internal(w, r, err)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		}},
	}
}
