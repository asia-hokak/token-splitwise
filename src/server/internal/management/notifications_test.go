package management

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func newUserID(t *testing.T, pool *pgxpool.Pool, handle string) string {
	t.Helper()
	var id string
	if err := pool.QueryRow(context.Background(), `INSERT INTO users (handle, display_name, password_hash)
		VALUES ($1, $1, 'synthetic-hash') RETURNING id::text`, handle).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func notify(t *testing.T, pool *pgxpool.Pool, userID, title string) string {
	t.Helper()
	if err := storage.InsertNotification(context.Background(), pool, storage.Notification{
		UserID: userID, Kind: "friend_request", Title: title,
	}); err != nil {
		t.Fatal(err)
	}
	var id string
	if err := pool.QueryRow(context.Background(), `SELECT id::text FROM notifications
		WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, userID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// userIDAuth treats the bearer token as the user id, so tests act as any user.
func userIDAuth(_ context.Context, token string) (string, string, error) {
	if id, ok := api.ParseID(token); ok {
		return id, "s", nil
	}
	return "", "", api.ErrUnauthenticated
}

func dbHandler(t *testing.T, pool *pgxpool.Pool, routes []api.Route) http.Handler {
	t.Helper()
	d := testDeps()
	d.pool = pool
	d.sessionAuth = userIDAuth
	return newTestHandler(t, d, routes)
}

func as(userID string) reqOpt { return withHeader("Authorization", "Bearer "+userID) }

func postJSON(h http.Handler, path, body string, opts ...reqOpt) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for _, o := range opts {
		o(req)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestNotificationsList(t *testing.T) {
	pool := storagetest.NewDB(t)
	alice, bob := newUserID(t, pool, "alice"), newUserID(t, pool, "bob")
	var ids []string
	for i := range 3 {
		ids = append(ids, notify(t, pool, alice, fmt.Sprint("n", i)))
	}
	notify(t, pool, bob, "not alice's")
	if _, err := pool.Exec(context.Background(), `INSERT INTO notifications (user_id, kind, title, subject_type, subject_id)
		VALUES ($1, 'share_created', 'with subject', 'share', $2)`, alice, ids[0]); err != nil {
		t.Fatal(err)
	}
	h := dbHandler(t, pool, notificationRoutes(pool))

	type page struct {
		Items      []map[string]any `json:"items"`
		NextCursor *string          `json:"next_cursor"`
	}
	get := func(path string) page {
		t.Helper()
		rec := do(h, "GET", path, as(alice))
		if rec.Code != 200 {
			t.Fatalf("GET %s = %d %s", path, rec.Code, rec.Body)
		}
		var p page
		if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
			t.Fatal(err)
		}
		return p
	}

	first := get("/api/notifications?limit=2")
	if len(first.Items) != 2 || first.NextCursor == nil || first.Items[0]["title"] != "with subject" || first.Items[1]["id"] != ids[2] {
		t.Fatalf("first page = %+v", first)
	}
	if subj, _ := first.Items[0]["subject"].(map[string]any); subj["type"] != "share" || subj["id"] != ids[0] {
		t.Errorf("subject = %v", first.Items[0]["subject"])
	}
	if _, has := first.Items[1]["subject"]; has {
		t.Error("null subject not omitted")
	}
	if _, has := first.Items[1]["read_at"]; has {
		t.Error("null read_at not omitted")
	}
	rest := get("/api/notifications?limit=2&cursor=" + *first.NextCursor)
	if len(rest.Items) != 2 || rest.NextCursor != nil || rest.Items[1]["id"] != ids[0] {
		t.Fatalf("second page = %+v", rest)
	}

	if rec := postJSON(h, "/api/notifications/read", `{"ids":["`+ids[1]+`"]}`, as(alice)); rec.Code != 204 {
		t.Fatalf("read = %d %s", rec.Code, rec.Body)
	}
	if unread := get("/api/notifications?unread=true"); len(unread.Items) != 3 {
		t.Fatalf("unread = %d items", len(unread.Items))
	}
	all := get("/api/notifications")
	for _, n := range all.Items {
		if _, read := n["read_at"]; read != (n["id"] == ids[1]) {
			t.Errorf("read_at on %v", n)
		}
	}
	if rec := do(h, "GET", "/api/notifications?unread=yes", as(alice)); rec.Code != 400 {
		t.Errorf("unread=yes = %d", rec.Code)
	}
}

func TestNotificationsReadIgnoresForeignIDs(t *testing.T) {
	pool := storagetest.NewDB(t)
	alice, bob := newUserID(t, pool, "alice"), newUserID(t, pool, "bob")
	bobs := notify(t, pool, bob, "bob's")
	h := dbHandler(t, pool, notificationRoutes(pool))

	if rec := postJSON(h, "/api/notifications/read", `{"ids":["`+bobs+`"]}`, as(alice)); rec.Code != 204 {
		t.Fatalf("foreign id = %d %s", rec.Code, rec.Body)
	}
	var readAt *string
	if err := pool.QueryRow(context.Background(), `SELECT read_at::text FROM notifications WHERE id = $1`, bobs).Scan(&readAt); err != nil {
		t.Fatal(err)
	}
	if readAt != nil {
		t.Fatal("alice marked bob's notification read")
	}

	if rec := postJSON(h, "/api/notifications/read", `{"ids":["`+strings.Repeat("ab", 32)+`","not_ours-1","`+bobs+`"]}`, as(alice)); rec.Code != 204 {
		t.Fatalf("contract-valid ids that are not ours = %d %s", rec.Code, rec.Body)
	}

	tooMany := `{"ids":[` + strings.TrimSuffix(strings.Repeat(`"`+bobs+`",`, 201), ",") + `]}`
	for name, body := range map[string]string{
		"empty":         `{"ids":[]}`,
		"missing":       `{}`,
		"201 ids":       tooMany,
		"malformed id":  `{"ids":["../x"]}`,
		"65-char id":    `{"ids":["` + strings.Repeat("a", 65) + `"]}`,
		"unknown field": `{"ids":["` + bobs + `"],"all":true}`,
	} {
		if rec := postJSON(h, "/api/notifications/read", body, as(alice)); rec.Code != 400 {
			t.Errorf("%s: status %d", name, rec.Code)
		}
	}
}
