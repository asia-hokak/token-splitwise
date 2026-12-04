package auth

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type principal struct{ userID, sessionID string }

type httpFixture struct {
	*fixture
	mux *http.ServeMux
}

func newHTTPFixture(t *testing.T) *httpFixture {
	t.Helper()
	f := newFixture(t)
	mux := http.NewServeMux()
	for _, rt := range Routes(f.svc) {
		mux.HandleFunc(rt.Pattern, rt.Handler)
	}
	return &httpFixture{fixture: f, mux: mux}
}

func (h *httpFixture) do(p principal, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	req = req.WithContext(api.WithPrincipal(req.Context(), p.userID, p.sessionID))
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}

func (h *httpFixture) signUp(handle string) principal {
	h.t.Helper()
	rec := h.do(principal{}, "POST", "/auth/register",
		`{"handle":"`+handle+`","display_name":"`+handle+`","password":"`+testPassword+`","session_mode":"bearer"}`)
	want(h.t, rec, http.StatusCreated)
	var s struct{ Token string }
	decode(h.t, rec, &s)
	uid, sid, err := h.svc.AuthenticateSession(h.ctx, s.Token)
	if err != nil {
		h.t.Fatal(err)
	}
	return principal{uid, sid}
}

func want(t *testing.T, rec *httptest.ResponseRecorder, status int) {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("status = %d, want %d: %s", rec.Code, status, rec.Body)
	}
}

func wantError(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) map[string]string {
	t.Helper()
	want(t, rec, status)
	var b struct {
		Error struct {
			Code   string
			Fields map[string]string
		}
	}
	decode(t, rec, &b)
	if b.Error.Code != code {
		t.Fatalf("error code = %q, want %q: %s", b.Error.Code, code, rec.Body)
	}
	return b.Error.Fields
}

func decode(t *testing.T, rec *httptest.ResponseRecorder, dst any) {
	t.Helper()
	if err := json.Unmarshal(rec.Body.Bytes(), dst); err != nil {
		t.Fatalf("decode %s: %v", rec.Body, err)
	}
}

func sessionCookie(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if c.Name == api.SessionCookie {
			return c
		}
	}
	return nil
}

func TestRoutesMatchContract(t *testing.T) {
	type policy struct {
		auth  api.Auth
		limit api.RateLimit
	}
	session := policy{api.Session, api.NoLimit}
	wantRoutes := map[string]policy{
		"POST /auth/register":                          {api.Public, api.RegisterLimit},
		"POST /auth/login":                             {api.Public, api.LoginIPLimit},
		"POST /auth/logout":                            session,
		"POST /auth/logout-all":                        session,
		"GET /me":                                      session,
		"GET /me/preferences":                          session,
		"PUT /me/preferences":                          session,
		"POST /me/password":                            {api.Session, api.LoginIPLimit},
		"GET /me/api-keys":                             session,
		"POST /me/api-keys":                            session,
		"DELETE /me/api-keys/{keyId}":                  session,
		"GET /friends":                                 session,
		"DELETE /friends/{userId}":                     session,
		"GET /friend-requests":                         session,
		"POST /friend-requests":                        {api.Session, api.FriendRequestLimit},
		"POST /friend-requests/{requestId}/{decision}": session,
		"GET /groups":                                  session,
		"POST /groups":                                 session,
		"GET /groups/{groupId}":                        session,
		"PATCH /groups/{groupId}":                      session,
		"GET /groups/{groupId}/members":                session,
		"POST /groups/{groupId}/members":               session,
		"DELETE /groups/{groupId}/members/{userId}":    session,
	}
	routes := (&handler{}).routes()
	if len(routes) != len(wantRoutes) {
		t.Fatalf("%d routes, want %d", len(routes), len(wantRoutes))
	}
	for _, rt := range routes {
		p, ok := wantRoutes[rt.Pattern]
		if !ok || rt.Auth != p.auth || rt.RateLimit != p.limit || rt.Idempotent || rt.Handler == nil {
			t.Errorf("route %q = auth %v limit %v, want %+v (known %v)", rt.Pattern, rt.Auth, rt.RateLimit, p, ok)
		}
	}
}

func TestErrorMapping(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{
		{invalid("name", "bad"), 400, "validation_failed"},
		{errUnauthenticated, 401, "unauthorized"},
		{errForbidden, 403, "forbidden"},
		{errNotFound, 404, "not_found"},
		{errConflict, 409, "conflict"},
		{fmt.Errorf("auth: %w", errKDFIPBusy), 429, "rate_limited"},
		{fmt.Errorf("auth: %w", errKDFServerBusy), 503, "server_busy"},
		{errors.New("pq: relation users at 10.0.0.5"), 500, "internal"},
	} {
		rec := httptest.NewRecorder()
		writeError(rec, httptest.NewRequest("GET", "/x", nil), tc.err)
		wantError(t, rec, tc.status, tc.code)
		if (tc.status == 429 || tc.status == 503) && rec.Header().Get("Retry-After") != "2" {
			t.Errorf("Retry-After = %q, want 2", rec.Header().Get("Retry-After"))
		}
		if strings.Contains(rec.Body.String(), "10.0.0.5") {
			t.Errorf("internal error leaked: %s", rec.Body)
		}
	}
	if errUnauthenticated != api.ErrUnauthenticated {
		t.Error("auth.errUnauthenticated is not api.ErrUnauthenticated")
	}
}

func TestRegisterAndLoginHTTP(t *testing.T) {
	h := newHTTPFixture(t)
	body := func(handle, mode string) string {
		b := `{"handle":"` + handle + `","display_name":"Alice","password":"` + testPassword + `"`
		if mode != "" {
			b += `,"session_mode":"` + mode + `"`
		}
		return b + "}"
	}

	rec := h.do(principal{}, "POST", "/auth/register", body("alice", ""))
	want(t, rec, http.StatusCreated)
	c := sessionCookie(rec)
	if c == nil || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode || c.Path != "/" {
		t.Fatalf("cookie = %+v", c)
	}
	if ttl := time.Duration(c.MaxAge) * time.Second; ttl < sessionTTL-time.Minute || ttl > sessionTTL {
		t.Fatalf("cookie Max-Age = %v", ttl)
	}
	if _, _, err := h.svc.AuthenticateSession(h.ctx, c.Value); err != nil {
		t.Fatalf("cookie value does not authenticate: %v", err)
	}
	var raw map[string]json.RawMessage
	decode(t, rec, &raw)
	if _, ok := raw["token"]; ok || strings.Contains(rec.Body.String(), c.Value) || strings.Contains(rec.Body.String(), testPassword) {
		t.Fatalf("cookie-mode body leaks a secret: %s", rec.Body)
	}
	var sess struct {
		ExpiresAt string `json:"expires_at"`
		User      struct {
			ID, Handle, DisplayName string
			CreatedAt               string `json:"created_at"`
		}
	}
	decode(t, rec, &sess)
	if sess.User.Handle != "alice" || !strings.HasSuffix(sess.User.CreatedAt, "Z") || !strings.HasSuffix(sess.ExpiresAt, "Z") {
		t.Fatalf("session body = %s", rec.Body)
	}

	rec = h.do(principal{}, "POST", "/auth/register", body("bob", "bearer"))
	want(t, rec, http.StatusCreated)
	var bearer struct{ Token string }
	decode(t, rec, &bearer)
	if !strings.HasPrefix(bearer.Token, "tss_") || sessionCookie(rec) != nil || len(rec.Result().Cookies()) != 0 {
		t.Fatalf("bearer register: token %d chars, cookies %v", len(bearer.Token), rec.Result().Cookies())
	}

	rec = h.do(principal{}, "POST", "/auth/login", `{"handle":"bob","password":"`+testPassword+`","session_mode":"bearer"}`)
	want(t, rec, http.StatusOK)
	decode(t, rec, &bearer)
	if !strings.HasPrefix(bearer.Token, "tss_") || len(rec.Result().Cookies()) != 0 {
		t.Fatalf("bearer login = %s", rec.Body)
	}
	rec = h.do(principal{}, "POST", "/auth/login", `{"handle":"bob","password":"`+testPassword+`"}`)
	want(t, rec, http.StatusOK)
	if sessionCookie(rec) == nil || strings.Contains(rec.Body.String(), `"token"`) {
		t.Fatalf("default login should set a cookie and omit the token: %s", rec.Body)
	}

	wrong := h.do(principal{}, "POST", "/auth/login", `{"handle":"bob","password":"wrong-password-1"}`)
	unknown := h.do(principal{}, "POST", "/auth/login", `{"handle":"nobody","password":"wrong-password-1"}`)
	wantError(t, wrong, http.StatusUnauthorized, "unauthorized")
	if wrong.Body.String() != unknown.Body.String() || unknown.Code != wrong.Code {
		t.Fatalf("login failures differ: %s vs %s", wrong.Body, unknown.Body)
	}

	wantError(t, h.do(principal{}, "POST", "/auth/register", body("alice", "bearer")), http.StatusConflict, "conflict")
	if f := wantError(t, h.do(principal{}, "POST", "/auth/register", body("carol", "jwt")), 400, "validation_failed"); f["session_mode"] == "" {
		t.Errorf("fields = %v", f)
	}
	if f := wantError(t, h.do(principal{}, "POST", "/auth/register", `{"handle":"carol","display_name":"C","password":"short"}`), 400, "validation_failed"); f["password"] == "" {
		t.Errorf("fields = %v", f)
	}
	if f := wantError(t, h.do(principal{}, "POST", "/auth/register", `{"handle":"carol","password":"`+testPassword+`"}`), 400, "validation_failed"); f["display_name"] == "" {
		t.Errorf("fields = %v", f)
	}
	if f := wantError(t, h.do(principal{}, "POST", "/auth/login", `{"handle":"bob","password":"x","is_admin":true}`), 400, "validation_failed"); f["is_admin"] == "" {
		t.Errorf("fields = %v", f)
	}
	wantError(t, h.do(principal{}, "POST", "/auth/login", `{"handle":`), 400, "validation_failed")
}

var hostCookieRE = regexp.MustCompile(`^__Host-ts_session=([^;]*); Path=/; Max-Age=(\d+); HttpOnly; Secure; SameSite=Strict$`)

// hostCookie checks the raw header too, so an extra attribute such as Domain fails.
func hostCookie(t *testing.T, rec *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	raw := rec.Header().Values("Set-Cookie")
	if len(raw) != 1 || !hostCookieRE.MatchString(raw[0]) {
		t.Fatalf("Set-Cookie = %q", raw)
	}
	c, err := http.ParseSetCookie(raw[0])
	if err != nil {
		t.Fatal(err)
	}
	if c.Name != "__Host-ts_session" || c.Path != "/" || c.Domain != "" || !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode {
		t.Fatalf("cookie = %+v", c)
	}
	return c
}

func TestSessionCookieIsHostPrefixed(t *testing.T) {
	h := newHTTPFixture(t)
	h.signUp("alice")
	login := func() principal {
		t.Helper()
		rec := h.do(principal{}, "POST", "/auth/login", `{"handle":"alice","password":"`+testPassword+`"}`)
		want(t, rec, http.StatusOK)
		c := hostCookie(t, rec)
		if c.MaxAge <= 0 || c.Value == "" {
			t.Fatalf("login cookie = %+v", c)
		}
		uid, sid, err := h.svc.AuthenticateSession(h.ctx, c.Value)
		if err != nil {
			t.Fatal(err)
		}
		return principal{uid, sid}
	}
	cleared := func(rec *httptest.ResponseRecorder) {
		t.Helper()
		want(t, rec, http.StatusNoContent)
		if c := hostCookie(t, rec); c.Value != "" || c.MaxAge >= 0 {
			t.Fatalf("cleared cookie = %+v", c)
		}
	}
	cleared(h.do(login(), "POST", "/auth/logout", ""))
	cleared(h.do(login(), "POST", "/auth/logout-all", ""))
}

func TestLogoutAndMeHTTP(t *testing.T) {
	h := newHTTPFixture(t)
	p := h.signUp("alice")

	rec := h.do(p, "GET", "/me", "")
	want(t, rec, http.StatusOK)
	var me map[string]any
	decode(t, rec, &me)
	if me["id"] != p.userID || me["handle"] != "alice" || me["password_hash"] != nil {
		t.Fatalf("me = %v", me)
	}

	rec = h.do(p, "POST", "/auth/logout", "")
	want(t, rec, http.StatusNoContent)
	if c := sessionCookie(rec); c == nil || c.Value != "" || c.MaxAge >= 0 {
		t.Fatalf("logout cookie = %+v", c)
	}
	if !strings.Contains(rec.Header().Get("Set-Cookie"), "Max-Age=0") {
		t.Fatalf("Set-Cookie = %q", rec.Header().Get("Set-Cookie"))
	}
	var revoked bool
	if err := h.pool.QueryRow(h.ctx, `SELECT revoked_at IS NOT NULL FROM sessions WHERE id = $1`, p.sessionID).Scan(&revoked); err != nil || !revoked {
		t.Fatalf("session revoked = %v, %v", revoked, err)
	}
}

func TestPreferencesHTTP(t *testing.T) {
	h := newHTTPFixture(t)
	alice, bob := h.signUp("alice"), h.signUp("bob")
	const unset = `{"theme":null,"mode":null,"source":null,"updated_at":null}`
	body := func(rec *httptest.ResponseRecorder) string { return strings.TrimSpace(rec.Body.String()) }
	put := func(b string) (string, time.Time) {
		t.Helper()
		rec := h.do(alice, "PUT", "/me/preferences", b)
		want(t, rec, http.StatusOK)
		var out struct {
			UpdatedAt string `json:"updated_at"`
		}
		decode(t, rec, &out)
		at, err := time.Parse(time.RFC3339Nano, out.UpdatedAt)
		if err != nil || !strings.HasSuffix(out.UpdatedAt, "Z") {
			t.Fatalf("updated_at = %q, %v", out.UpdatedAt, err)
		}
		if got := h.do(alice, "GET", "/me/preferences", ""); body(got) != body(rec) {
			t.Fatalf("GET = %s, want the PUT echo %s", got.Body, rec.Body)
		}
		return body(rec), at
	}

	rec := h.do(alice, "GET", "/me/preferences", "")
	want(t, rec, http.StatusOK)
	if body(rec) != unset {
		t.Fatalf("GET with no row = %s", rec.Body)
	}

	first, firstAt := put(`{"theme":"catppuccin","mode":"dark"}`)
	if !strings.HasPrefix(first, `{"theme":"catppuccin","mode":"dark","source":null,`) {
		t.Fatalf("PUT = %s", first)
	}
	for _, source := range []string{`"tui"`, `"gui"`, `null`, `"tui"`} {
		b := `{"theme":"nord","mode":"dark","source":` + source + `}`
		if got, _ := put(b); !strings.HasPrefix(got, strings.TrimSuffix(b, "}")+",") {
			t.Errorf("PUT %s = %s", b, got)
		}
	}
	second, secondAt := put(`{"theme":null,"mode":"light"}`)
	if !strings.HasPrefix(second, `{"theme":null,"mode":"light","source":null,`) || !secondAt.After(firstAt) {
		t.Fatalf("second PUT = %s, after %v", second, firstAt)
	}
	if _, err := h.pool.Exec(h.ctx, `UPDATE user_preferences SET source = 'web' WHERE user_id = $1`, alice.userID); err == nil {
		t.Fatal("the database stored source web")
	}
	var rows int
	if err := h.pool.QueryRow(h.ctx, `SELECT count(*) FROM user_preferences WHERE user_id = $1`, alice.userID).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("rows = %d, %v", rows, err)
	}

	for b, field := range map[string]string{
		`{"mode":"dark"}`:                                           "theme",
		`{"theme":"x"}`:                                             "mode",
		`{"theme":"x","mode":"dark","font":1}`:                      "font",
		`{"theme":"Catppuccin","mode":"dark"}`:                      "theme",
		`{"theme":"-x","mode":"dark"}`:                              "theme",
		`{"theme":"` + strings.Repeat("a", 33) + `","mode":"dark"}`: "theme",
		`{"theme":123,"mode":"dark"}`:                               "theme",
		`{"theme":"x","mode":"system"}`:                             "mode",
		`{"theme":"x","mode":"dark","source":"web"}`:                "source",
		`{"theme":"x","mode":"dark","source":"TUI"}`:                "source",
		`{"theme":"x","mode":"dark","source":""}`:                   "source",
		`{"theme":"x","mode":"dark","source":1}`:                    "source",
		`{"theme":"x","mode":"dark","source":["tui"]}`:              "source",
	} {
		if fields := wantError(t, h.do(alice, "PUT", "/me/preferences", b), http.StatusBadRequest, "validation_failed"); fields[field] == "" {
			t.Errorf("PUT %s fields = %v, want %s", b, fields, field)
		}
	}
	if fields := wantError(t, h.do(alice, "PUT", "/me/preferences", `{}`), http.StatusBadRequest, "validation_failed"); fields["theme"] != "required" || fields["mode"] != "required" {
		t.Errorf("PUT {} fields = %v", fields)
	}
	if got := h.do(alice, "GET", "/me/preferences", ""); body(got) != second {
		t.Fatalf("a rejected PUT changed the row: %s", got.Body)
	}

	if got := h.do(bob, "GET", "/me/preferences", ""); body(got) != unset {
		t.Fatalf("bob sees %s", got.Body)
	}
	if _, err := h.pool.Exec(h.ctx, `DELETE FROM users WHERE id = $1`, alice.userID); err != nil {
		t.Fatal(err)
	}
	if err := h.pool.QueryRow(h.ctx, `SELECT count(*) FROM user_preferences`).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("rows after deleting the user = %d, %v", rows, err)
	}
}

func TestLogoutAllHTTP(t *testing.T) {
	h := newHTTPFixture(t)
	alice, bob := h.signUp("alice"), h.signUp("bob")
	login := func() string {
		t.Helper()
		_, s, err := h.svc.login(h.ctx, testIP, "alice", testPassword)
		if err != nil {
			t.Fatal(err)
		}
		return s.Token
	}
	authenticates := func(token string) bool {
		_, _, err := h.svc.AuthenticateSession(h.ctx, token)
		return err == nil
	}
	active := func(sessionID string) bool {
		var ok bool
		if err := h.pool.QueryRow(h.ctx, `SELECT revoked_at IS NULL FROM sessions WHERE id = $1`, sessionID).Scan(&ok); err != nil {
			t.Fatal(err)
		}
		return ok
	}
	_, key, err := h.svc.createAPIKey(h.ctx, alice.userID, "k")
	if err != nil {
		t.Fatal(err)
	}

	wantError(t, h.do(alice, "POST", "/auth/logout-all", `{"keep_current":"yes"}`), 400, "validation_failed")
	wantError(t, h.do(alice, "POST", "/auth/logout-all", `{"everyone":true}`), 400, "validation_failed")

	other := login()
	rec := h.do(alice, "POST", "/auth/logout-all", `{"keep_current":true}`)
	want(t, rec, http.StatusNoContent)
	if c := sessionCookie(rec); c != nil {
		t.Fatalf("keep_current cleared the cookie: %+v", c)
	}
	if !active(alice.sessionID) || authenticates(other) {
		t.Fatalf("keep_current: current active = %v, other authenticates = %v", active(alice.sessionID), authenticates(other))
	}

	other = login()
	rec = h.do(alice, "POST", "/auth/logout-all", "")
	want(t, rec, http.StatusNoContent)
	if c := sessionCookie(rec); c == nil || c.Value != "" || c.MaxAge >= 0 {
		t.Fatalf("logout-all cookie = %+v", c)
	}
	if active(alice.sessionID) || authenticates(other) {
		t.Fatal("a session survived logout-all")
	}
	if !active(bob.sessionID) {
		t.Fatal("logout-all revoked another user's session")
	}
	if _, err := h.svc.AuthenticateProxyKey(h.ctx, key); err != nil {
		t.Fatalf("logout-all revoked an api key: %v", err)
	}

	limited := &handler{svc: h.svc, logoutAllLimit: api.NewLimiter(1, time.Hour)}
	call := func(p principal) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/auth/logout-all", nil)
		req = req.WithContext(api.WithPrincipal(req.Context(), p.userID, p.sessionID))
		rec := httptest.NewRecorder()
		limited.logoutAll(rec, req)
		return rec
	}
	want(t, call(alice), http.StatusNoContent)
	wantError(t, call(alice), 429, "rate_limited")
	want(t, call(bob), http.StatusNoContent)
}

func TestAPIKeysHTTP(t *testing.T) {
	h := newHTTPFixture(t)
	alice, bob := h.signUp("alice"), h.signUp("bob")

	var ids []string
	for _, name := range []string{"one", "two", "three"} {
		rec := h.do(alice, "POST", "/me/api-keys", `{"name":"`+name+`"}`)
		want(t, rec, http.StatusCreated)
		var k map[string]any
		decode(t, rec, &k)
		secret, _ := k["secret"].(string)
		if !strings.HasPrefix(secret, "tsk_") || k["prefix"] != secret[:12] || k["name"] != name {
			t.Fatalf("created key = %v", k)
		}
		if v, ok := k["last_used_at"]; !ok || v != nil {
			t.Fatalf("last_used_at = %v, %v; want explicit null", v, ok)
		}
		ids = append(ids, k["id"].(string))
	}
	wantError(t, h.do(alice, "POST", "/me/api-keys", `{"name":""}`), 400, "validation_failed")
	wantError(t, h.do(alice, "POST", "/me/api-keys", `{"name":"x","scopes":["admin"]}`), 400, "validation_failed")

	type page struct {
		Items []struct {
			ID     string
			Secret *string
		}
		NextCursor *string `json:"next_cursor"`
	}
	var p page
	rec := h.do(alice, "GET", "/me/api-keys?limit=2", "")
	want(t, rec, http.StatusOK)
	decode(t, rec, &p)
	if len(p.Items) != 2 || p.Items[0].ID != ids[2] || p.NextCursor == nil || *p.NextCursor != ids[1] {
		t.Fatalf("page 1 = %s", rec.Body)
	}
	if strings.Contains(rec.Body.String(), "secret") {
		t.Fatalf("list exposes secrets: %s", rec.Body)
	}
	rec = h.do(alice, "GET", "/me/api-keys?limit=2&cursor="+*p.NextCursor, "")
	decode(t, rec, &p)
	if len(p.Items) != 1 || p.Items[0].ID != ids[0] || p.NextCursor != nil {
		t.Fatalf("page 2 = %s", rec.Body)
	}
	for _, q := range []string{"limit=0", "limit=101", "limit=x", "cursor=nope"} {
		wantError(t, h.do(alice, "GET", "/me/api-keys?"+q, ""), 400, "validation_failed")
	}
	rec = h.do(bob, "GET", "/me/api-keys", "")
	if want(t, rec, http.StatusOK); rec.Body.String() != "{\"items\":[],\"next_cursor\":null}\n" {
		t.Fatalf("bob's keys = %s", rec.Body)
	}

	wantError(t, h.do(bob, "DELETE", "/me/api-keys/"+ids[0], ""), 404, "not_found")
	wantError(t, h.do(alice, "DELETE", "/me/api-keys/sec_unknown_id", ""), 404, "not_found")
	want(t, h.do(alice, "DELETE", "/me/api-keys/"+strings.ToUpper(ids[0]), ""), http.StatusNoContent)
	wantError(t, h.do(alice, "DELETE", "/me/api-keys/"+ids[0], ""), 404, "not_found")

	for range maxAPIKeys - 2 {
		want(t, h.do(alice, "POST", "/me/api-keys", `{"name":"more"}`), http.StatusCreated)
	}
	rec = h.do(alice, "POST", "/me/api-keys", `{"name":"one too many"}`)
	if wantError(t, rec, 409, "conflict"); !strings.Contains(rec.Body.String(), "revoke one first") {
		t.Fatalf("409 body = %s", rec.Body)
	}
}

func TestFriendsHTTP(t *testing.T) {
	h := newHTTPFixture(t)
	alice, bob, carol := h.signUp("alice"), h.signUp("bob"), h.signUp("carol")

	wantError(t, h.do(alice, "POST", "/friend-requests", `{"handle":"nobody"}`), 404, "not_found")
	wantError(t, h.do(alice, "POST", "/friend-requests", `{"handle":"alice"}`), 400, "validation_failed")
	wantError(t, h.do(alice, "POST", "/friend-requests", `{}`), 400, "validation_failed")
	rec := h.do(alice, "POST", "/friend-requests", `{"handle":"bob"}`)
	want(t, rec, http.StatusCreated)
	var fr struct {
		ID        string
		From, To  api.UserRef
		Status    string
		CreatedAt string `json:"created_at"`
	}
	decode(t, rec, &fr)
	if fr.From.ID != alice.userID || fr.To.Handle != "bob" || fr.To.DisplayName != "bob" || fr.Status != "pending" || fr.CreatedAt == "" {
		t.Fatalf("friend request = %s", rec.Body)
	}
	wantError(t, h.do(bob, "POST", "/friend-requests", `{"handle":"alice"}`), 409, "conflict")

	type page struct{ Items []struct{ ID string } }
	var p page
	decode(t, h.do(bob, "GET", "/friend-requests", ""), &p)
	if len(p.Items) != 1 || p.Items[0].ID != fr.ID {
		t.Fatalf("bob incoming (default) = %+v", p)
	}
	decode(t, h.do(alice, "GET", "/friend-requests?direction=outgoing", ""), &p)
	if len(p.Items) != 1 {
		t.Fatalf("alice outgoing = %+v", p)
	}
	wantError(t, h.do(alice, "GET", "/friend-requests?direction=both", ""), 400, "validation_failed")

	wantError(t, h.do(bob, "POST", "/friend-requests/"+fr.ID+"/maybe", ""), 404, "not_found")
	wantError(t, h.do(bob, "POST", "/friend-requests/sec_unknown_id/accept", ""), 404, "not_found")
	wantError(t, h.do(carol, "POST", "/friend-requests/"+fr.ID+"/accept", ""), 404, "not_found")
	rec = h.do(bob, "POST", "/friend-requests/"+fr.ID+"/accept", "")
	want(t, rec, http.StatusOK)
	decode(t, rec, &fr)
	if fr.Status != "accepted" {
		t.Fatalf("accepted = %s", rec.Body)
	}
	wantError(t, h.do(bob, "POST", "/friend-requests/"+fr.ID+"/decline", ""), 409, "conflict")

	rec = h.do(alice, "GET", "/friends", "")
	want(t, rec, http.StatusOK)
	var friends struct {
		Items []struct {
			User  api.UserRef
			Since string
			Net   api.Money
		}
	}
	decode(t, rec, &friends)
	if len(friends.Items) != 1 || friends.Items[0].User.ID != bob.userID || friends.Items[0].Net != (api.Money{Amount: "0", Currency: "USD"}) || friends.Items[0].Since == "" {
		t.Fatalf("friends = %s", rec.Body)
	}

	wantError(t, h.do(alice, "DELETE", "/friends/"+carol.userID, ""), 404, "not_found")
	wantError(t, h.do(alice, "DELETE", "/friends/sec_unknown_id", ""), 404, "not_found")
	want(t, h.do(alice, "DELETE", "/friends/"+bob.userID, ""), http.StatusNoContent)
	if calls := h.revoker.takeCalls(); !slices.Equal(calls, []string{"direct:" + alice.userID + ":" + bob.userID}) {
		t.Fatalf("revoker calls = %v", calls)
	}
	wantError(t, h.do(bob, "DELETE", "/friends/"+alice.userID, ""), 404, "not_found")
}

func TestGroupsHTTP(t *testing.T) {
	h := newHTTPFixture(t)
	owner, member, outsider := h.signUp("owner"), h.signUp("member"), h.signUp("outsider")
	u := func(p principal) user {
		return user{ID: p.userID, Handle: map[string]string{owner.userID: "owner", member.userID: "member", outsider.userID: "outsider"}[p.userID]}
	}
	h.befriend(u(owner), u(member))

	rec := h.do(owner, "POST", "/groups", `{"name":"Hackers","description":"weekend"}`)
	want(t, rec, http.StatusCreated)
	var g map[string]any
	decode(t, rec, &g)
	gid, _ := g["id"].(string)
	if g["name"] != "Hackers" || g["description"] != "weekend" || g["member_count"] != 1.0 || g["my_role"] != "owner" || g["created_at"] == nil {
		t.Fatalf("group = %s", rec.Body)
	}
	wantError(t, h.do(owner, "POST", "/groups", `{"description":"no name"}`), 400, "validation_failed")
	wantError(t, h.do(owner, "POST", "/groups", `{"name":"x","__proto__":{}}`), 400, "validation_failed")
	wantError(t, h.do(owner, "POST", "/groups", `null`), 400, "validation_failed")

	wantError(t, h.do(owner, "POST", "/groups/"+gid+"/members", `{"user_id":"not-an-id"}`), 400, "validation_failed")
	wantError(t, h.do(owner, "POST", "/groups/"+gid+"/members", `{"user_id":"`+outsider.userID+`"}`), 404, "not_found")
	rec = h.do(owner, "POST", "/groups/"+gid+"/members", `{"user_id":"`+member.userID+`"}`)
	want(t, rec, http.StatusCreated)
	var m struct {
		User     api.UserRef
		Role     string
		JoinedAt string `json:"joined_at"`
	}
	decode(t, rec, &m)
	if m.User.ID != member.userID || m.Role != "member" || m.JoinedAt == "" {
		t.Fatalf("member = %s", rec.Body)
	}
	wantError(t, h.do(owner, "POST", "/groups/"+gid+"/members", `{"user_id":"`+member.userID+`"}`), 409, "conflict")

	rec = h.do(member, "GET", "/groups/"+gid+"/members?limit=1", "")
	want(t, rec, http.StatusOK)
	var members struct {
		Items      []struct{ User api.UserRef }
		NextCursor *string `json:"next_cursor"`
	}
	decode(t, rec, &members)
	if len(members.Items) != 1 || members.NextCursor == nil || *members.NextCursor != members.Items[0].User.ID {
		t.Fatalf("members page = %s", rec.Body)
	}

	wantError(t, h.do(member, "PATCH", "/groups/"+gid, `{"name":"pwned"}`), 403, "forbidden")
	wantError(t, h.do(member, "DELETE", "/groups/"+gid+"/members/"+owner.userID, ""), 403, "forbidden")
	wantError(t, h.do(owner, "DELETE", "/groups/"+gid+"/members/"+owner.userID, ""), 409, "conflict")
	rec = h.do(owner, "PATCH", "/groups/"+gid, `{"name":"Renamed"}`)
	want(t, rec, http.StatusOK)
	decode(t, rec, &g)
	if g["name"] != "Renamed" || g["description"] != "weekend" || g["member_count"] != 2.0 {
		t.Fatalf("patched = %s", rec.Body)
	}
	wantError(t, h.do(owner, "PATCH", "/groups/"+gid, `{"description":"x"}`), 400, "validation_failed")

	for _, tc := range []struct{ method, path, body string }{
		{"GET", "/groups/" + gid, ""},
		{"GET", "/groups/" + gid + "/members", ""},
		{"PATCH", "/groups/" + gid, `{"name":"pwned"}`},
		{"POST", "/groups/" + gid + "/members", `{"user_id":"` + outsider.userID + `"}`},
		{"DELETE", "/groups/" + gid + "/members/" + member.userID, ""},
		{"GET", "/groups/sec_unknown_id", ""},
		{"GET", "/groups/has.dot", ""},
	} {
		wantError(t, h.do(outsider, tc.method, tc.path, tc.body), 404, "not_found")
	}
	var list struct{ Items []struct{ ID string } }
	decode(t, h.do(outsider, "GET", "/groups", ""), &list)
	if len(list.Items) != 0 {
		t.Fatalf("outsider groups = %+v", list)
	}

	want(t, h.do(member, "DELETE", "/groups/"+gid+"/members/"+member.userID, ""), http.StatusNoContent)
	if calls := h.revoker.takeCalls(); !slices.Equal(calls, []string{"group:" + gid + ":" + member.userID + ":" + member.userID}) {
		t.Fatalf("revoker calls = %v", calls)
	}
	wantError(t, h.do(member, "GET", "/groups/"+gid, ""), 404, "not_found")
}

func TestBidiControlsRefusedHTTP(t *testing.T) {
	h := newHTTPFixture(t)
	owner := h.signUp("owner")
	rec := h.do(owner, "POST", "/groups", `{"name":"Hackers","description":"weekend"}`)
	want(t, rec, http.StatusCreated)
	var g struct{ ID string }
	decode(t, rec, &g)

	for _, tc := range []struct {
		field      string
		p          principal
		method     string
		path, body string
	}{
		{"display_name", principal{}, "POST", "/auth/register", `{"handle":"eve","display_name":"eve\u202egnp.exe","password":"` + testPassword + `","session_mode":"bearer"}`},
		{"name", owner, "POST", "/groups", `{"name":"Team \u2067x"}`},
		{"description", owner, "POST", "/groups", `{"name":"Team","description":"a\u202ab"}`},
		{"name", owner, "PATCH", "/groups/" + g.ID, `{"name":"Team \u2069x"}`},
		{"description", owner, "PATCH", "/groups/" + g.ID, `{"name":"Team","description":"a\u202db"}`},
		{"name", owner, "POST", "/me/api-keys", `{"name":"laptop \u2066x"}`},
	} {
		t.Run(tc.method+" "+tc.path+" "+tc.field, func(t *testing.T) {
			fields := wantError(t, h.do(tc.p, tc.method, tc.path, tc.body), 400, "validation_failed")
			if fields[tc.field] == "" {
				t.Fatalf("fields = %v, want %q", fields, tc.field)
			}
		})
	}
	rec = h.do(owner, "GET", "/groups/"+g.ID, "")
	if want(t, rec, http.StatusOK); !strings.Contains(rec.Body.String(), `"name":"Hackers"`) {
		t.Fatalf("group after refused PATCH = %s", rec.Body)
	}
}

func TestLoginLimitedPerHandleAndIP(t *testing.T) {
	h := newHTTPFixture(t)
	h.register("alice")
	h.register("bob")
	limited := &handler{svc: h.svc, loginLimit: api.NewLimiter(2, time.Hour)}
	login := func(handle, ip string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/auth/login", strings.NewReader(`{"handle":"`+handle+`","password":"wrong-password-1"}`))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = ip + ":1234"
		rec := httptest.NewRecorder()
		limited.login(rec, req)
		return rec
	}

	wantError(t, login("alice", "192.0.2.1"), 401, "unauthorized")
	wantError(t, login("alice", "192.0.2.1"), 401, "unauthorized")
	rec := login("alice", "192.0.2.1")
	wantError(t, rec, 429, "rate_limited")
	if ra := rec.Header().Get("Retry-After"); ra == "" || strings.ContainsAny(ra, ".-") {
		t.Fatalf("Retry-After = %q", ra)
	}
	wantError(t, login("bob", "192.0.2.1"), 401, "unauthorized")
	wantError(t, login("alice", "192.0.2.2"), 401, "unauthorized")

	wantError(t, login("NOT VALID", "192.0.2.9"), 400, "validation_failed")
}

func TestChangePasswordHTTP(t *testing.T) {
	h := newHTTPFixture(t)
	alice := h.signUp("alice")
	body := func(current, next string) string {
		return `{"current_password":"` + current + `","new_password":"` + next + `"}`
	}

	if f := wantError(t, h.do(alice, "POST", "/me/password", body("not-the-password", "another-password-456")), 400, "validation_failed"); f["current_password"] == "" {
		t.Fatalf("fields = %v", f)
	}
	if f := wantError(t, h.do(alice, "POST", "/me/password", body(testPassword, "short")), 400, "validation_failed"); f["new_password"] == "" {
		t.Fatalf("fields = %v", f)
	}
	wantError(t, h.do(alice, "POST", "/me/password", `{"new_password":"another-password-456","hint":"x"}`), 400, "validation_failed")
	wantError(t, h.do(alice, "POST", "/me/password", ""), 400, "validation_failed")
	want(t, h.do(alice, "POST", "/me/password", body(testPassword, "another-password-456")), http.StatusNoContent)
	want(t, h.do(alice, "GET", "/me", ""), http.StatusOK)

	bob := h.signUp("bob")
	limited := &handler{svc: h.svc, loginLimit: api.NewLimiter(2, time.Hour)}
	call := func(f http.HandlerFunc, p principal, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = "192.0.2.1:1234"
		req = req.WithContext(api.WithPrincipal(req.Context(), p.userID, p.sessionID))
		rec := httptest.NewRecorder()
		f(rec, req)
		return rec
	}
	wantError(t, call(limited.login, principal{}, "/auth/login", `{"handle":"bob","password":"wrong-password-1"}`), 401, "unauthorized")
	wantError(t, call(limited.changePassword, bob, "/me/password", body("wrong-password-1", "another-password-456")), 400, "validation_failed")
	rec := call(limited.changePassword, bob, "/me/password", body(testPassword, "another-password-456"))
	wantError(t, rec, 429, "rate_limited")
	if rec.Header().Get("Retry-After") == "" {
		t.Fatal("429 without Retry-After")
	}
}

func TestPasswordRoutesRefuseWhenKDFBusy(t *testing.T) {
	h := newHTTPFixture(t)
	p := h.signUp("alice")
	setKDFWait(t, 50*time.Millisecond)
	for range maxConcurrentKDF {
		h.svc.kdfSlots <- struct{}{}
	}
	for _, tc := range []struct {
		path, body string
		as         principal
	}{
		{"/auth/login", `{"handle":"alice","password":"` + testPassword + `"}`, principal{}},
		{"/auth/register", `{"handle":"bob","display_name":"Bob","password":"` + testPassword + `"}`, principal{}},
		{"/me/password", `{"current_password":"` + testPassword + `","new_password":"another-password-456"}`, p},
	} {
		wantServerBusy(t, h.do(tc.as, "POST", tc.path, tc.body))
	}
}

func wantServerBusy(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	want(t, rec, http.StatusServiceUnavailable)
	if secs, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || secs < 1 {
		t.Fatalf("Retry-After = %q, want an integer >= 1", rec.Header().Get("Retry-After"))
	}
	var b struct {
		Error struct{ Code, Message string }
	}
	decode(t, rec, &b)
	if b.Error.Code != "server_busy" || b.Error.Message != "The server is busy; try again in a few seconds." {
		t.Fatalf("error = %+v, want server_busy with the busy message", b.Error)
	}
}

func TestPasswordRoutesAllowOneKDFPerClientIP(t *testing.T) {
	setKDFWait(t, time.Minute)
	h := newHTTPFixture(t)
	p := h.signUp("alice")
	call := func(ip string, p principal, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = ip + ":1234"
		req = req.WithContext(api.WithPrincipal(req.Context(), p.userID, p.sessionID))
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		return rec
	}
	loginBody := `{"handle":"alice","password":"` + testPassword + `"}`
	if err := h.svc.acquireKDF(h.ctx, "192.0.2.1"); err != nil {
		t.Fatal(err)
	}
	waiting := make(chan *httptest.ResponseRecorder, 1)
	go func() { waiting <- call("192.0.2.1", principal{}, "/auth/login", loginBody) }()
	waitKDFRefs(t, h.svc, "192.0.2.1", 2)
	want(t, call("192.0.2.2", principal{}, "/auth/login", loginBody), http.StatusOK)
	select {
	case rec := <-waiting:
		t.Fatalf("login from an IP already hashing = %d, want it to wait", rec.Code)
	default:
	}
	h.svc.releaseKDF("192.0.2.1")
	want(t, <-waiting, http.StatusOK)

	setKDFWait(t, 50*time.Millisecond)
	if err := h.svc.acquireKDF(h.ctx, "192.0.2.1"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path, body string
		as         principal
	}{
		{"/auth/login", loginBody, principal{}},
		{"/auth/register", `{"handle":"bob","display_name":"Bob","password":"` + testPassword + `"}`, principal{}},
		{"/me/password", `{"current_password":"` + testPassword + `","new_password":"another-password-456"}`, p},
	} {
		rec := call("192.0.2.1", tc.as, tc.path, tc.body)
		wantError(t, rec, 429, "rate_limited")
		if rec.Header().Get("Retry-After") == "" {
			t.Fatalf("%s: 429 without Retry-After", tc.path)
		}
	}
	h.svc.releaseKDF("192.0.2.1")
	if len(h.svc.kdfByIP) != 0 {
		t.Fatalf("%d IPs still hold a slot", len(h.svc.kdfByIP))
	}
}

func TestConcurrentRegistersFromOneIP(t *testing.T) {
	setKDFWait(t, time.Minute)
	h := newHTTPFixture(t)
	recs := make([]*httptest.ResponseRecorder, 5)
	var wg sync.WaitGroup
	for i := range recs {
		wg.Go(func() {
			recs[i] = h.do(principal{}, "POST", "/auth/register",
				fmt.Sprintf(`{"handle":"user_%d","display_name":"U","password":"%s"}`, i, testPassword))
		})
	}
	wg.Wait()
	for _, rec := range recs {
		want(t, rec, http.StatusCreated)
	}
}

func TestConflictMessages(t *testing.T) {
	h := newHTTPFixture(t)
	alice, bob := h.signUp("alice"), h.signUp("bob")
	var fr struct{ ID string }
	decode(t, h.do(alice, "POST", "/friend-requests", `{"handle":"bob"}`), &fr)
	var g struct{ ID string }

	cases := []struct {
		name, want string
		call       func() *httptest.ResponseRecorder
	}{
		{"register a taken handle", "That handle is taken; pick another.", func() *httptest.ResponseRecorder {
			return h.do(principal{}, "POST", "/auth/register", `{"handle":"alice","display_name":"A","password":"`+testPassword+`"}`)
		}},
		{"ask back while a request waits", "A friend request between you two is already waiting for an answer.", func() *httptest.ResponseRecorder {
			return h.do(bob, "POST", "/friend-requests", `{"handle":"alice"}`)
		}},
		{"answer twice", "You already answered this friend request.", func() *httptest.ResponseRecorder {
			want(t, h.do(bob, "POST", "/friend-requests/"+fr.ID+"/accept", ""), http.StatusOK)
			return h.do(bob, "POST", "/friend-requests/"+fr.ID+"/decline", "")
		}},
		{"ask a friend", "You are already friends with @bob.", func() *httptest.ResponseRecorder {
			return h.do(alice, "POST", "/friend-requests", `{"handle":"bob"}`)
		}},
		{"add a member twice", "This person is already in the group.", func() *httptest.ResponseRecorder {
			decode(t, h.do(bob, "POST", "/groups", `{"name":"g"}`), &g)
			want(t, h.do(bob, "POST", "/groups/"+g.ID+"/members", `{"user_id":"`+alice.userID+`"}`), http.StatusCreated)
			return h.do(bob, "POST", "/groups/"+g.ID+"/members", `{"user_id":"`+alice.userID+`"}`)
		}},
		{"owner leaves", "You own this group, so you cannot leave it.", func() *httptest.ResponseRecorder {
			return h.do(bob, "DELETE", "/groups/"+g.ID+"/members/"+bob.userID, "")
		}},
	}
	for _, c := range cases {
		rec := c.call()
		var out struct {
			Error struct{ Code, Message string }
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || rec.Code != http.StatusConflict ||
			out.Error.Code != "conflict" || out.Error.Message != c.want {
			t.Errorf("%s: %d %s, want 409 conflict %q", c.name, rec.Code, rec.Body, c.want)
		}
	}
}

func TestBareConflictIsStill409(t *testing.T) {
	for err, msg := range map[error]string{
		errConflict: "This changed in the meantime; check it and try again.",
		fmt.Errorf("auth: wrapped: %w", errConflict): "This changed in the meantime; check it and try again.",
		errTooManyAPIKeys: "you already have 25 active API keys; revoke one first",
	} {
		rec := httptest.NewRecorder()
		writeError(rec, httptest.NewRequest("POST", "/x", nil), err)
		var out struct {
			Error struct{ Code, Message string }
		}
		if jerr := json.Unmarshal(rec.Body.Bytes(), &out); jerr != nil || rec.Code != http.StatusConflict ||
			out.Error.Code != "conflict" || out.Error.Message != msg {
			t.Errorf("%v: %d %s, want %q", err, rec.Code, rec.Body, msg)
		}
	}
}
