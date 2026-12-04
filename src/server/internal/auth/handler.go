package auth

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type handler struct {
	svc *Service
	// Per handle+IP, on top of the route's per-IP limit, so one address cannot brute-force
	// one account and a shared address cannot lock everyone out.
	loginLimit api.Limiter
	// Per user: the contract allows 429 here and no route-level limit fits.
	logoutAllLimit api.Limiter
}

func Routes(svc *Service) []api.Route {
	return (&handler{
		svc:            svc,
		loginLimit:     api.NewLoginLimiter(),
		logoutAllLimit: api.NewLimiter(10, time.Hour),
	}).routes()
}

func (h *handler) routes() []api.Route {
	return []api.Route{
		{Pattern: "POST /auth/register", Auth: api.Public, RateLimit: api.RegisterLimit, Handler: h.register},
		{Pattern: "POST /auth/login", Auth: api.Public, RateLimit: api.LoginIPLimit, Handler: h.login},
		{Pattern: "POST /auth/logout", Auth: api.Session, Handler: h.logout},
		{Pattern: "POST /auth/logout-all", Auth: api.Session, Handler: h.logoutAll},
		{Pattern: "GET /me", Auth: api.Session, Handler: h.me},
		{Pattern: "GET /me/preferences", Auth: api.Session, Handler: h.getPreferences},
		{Pattern: "PUT /me/preferences", Auth: api.Session, Handler: h.putPreferences},
		{Pattern: "POST /me/password", Auth: api.Session, RateLimit: api.LoginIPLimit, Handler: h.changePassword},
		{Pattern: "GET /me/api-keys", Auth: api.Session, Handler: h.listAPIKeys},
		{Pattern: "POST /me/api-keys", Auth: api.Session, Handler: h.createAPIKey},
		{Pattern: "DELETE /me/api-keys/{keyId}", Auth: api.Session, Handler: h.revokeAPIKey},
		{Pattern: "GET /friends", Auth: api.Session, Handler: h.listFriends},
		{Pattern: "DELETE /friends/{userId}", Auth: api.Session, Handler: h.removeFriend},
		{Pattern: "GET /friend-requests", Auth: api.Session, Handler: h.listFriendRequests},
		{Pattern: "POST /friend-requests", Auth: api.Session, RateLimit: api.FriendRequestLimit, Handler: h.sendFriendRequest},
		{Pattern: "POST /friend-requests/{requestId}/{decision}", Auth: api.Session, Handler: h.respondFriendRequest},
		{Pattern: "GET /groups", Auth: api.Session, Handler: h.listGroups},
		{Pattern: "POST /groups", Auth: api.Session, Handler: h.createGroup},
		{Pattern: "GET /groups/{groupId}", Auth: api.Session, Handler: h.getGroup},
		{Pattern: "PATCH /groups/{groupId}", Auth: api.Session, Handler: h.updateGroup},
		{Pattern: "GET /groups/{groupId}/members", Auth: api.Session, Handler: h.listMembers},
		{Pattern: "POST /groups/{groupId}/members", Auth: api.Session, Handler: h.addMember},
		{Pattern: "DELETE /groups/{groupId}/members/{userId}", Auth: api.Session, Handler: h.removeMember},
	}
}

func writeError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, errUnauthenticated):
		api.Error(w, http.StatusUnauthorized, "unauthorized", "invalid handle or password")
	case errors.Is(err, errForbidden):
		api.Error(w, http.StatusForbidden, "forbidden", "your role does not allow this")
	// Before ServiceError: errTooManyAPIKeys wraps errConflict.
	case errors.Is(err, errTooManyAPIKeys):
		api.Error(w, http.StatusConflict, "conflict", fmt.Sprintf("you already have %d active API keys; revoke one first", maxAPIKeys))
	case errors.Is(err, errKDFIPBusy):
		api.RateLimited(w, kdfWait)
	case errors.Is(err, errKDFServerBusy):
		w.Header().Set("Retry-After", strconv.Itoa(max(int(math.Ceil(kdfWait.Seconds())), 1)))
		api.Error(w, http.StatusServiceUnavailable, "server_busy", "The server is busy; try again in a few seconds.")
	default:
		api.ServiceError(w, r, err, errNotFound, errConflict)
	}
}

type userJSON struct {
	ID          string    `json:"id"`
	Handle      string    `json:"handle"`
	DisplayName string    `json:"display_name"`
	CreatedAt   time.Time `json:"created_at"`
}

func userOf(u user) userJSON {
	return userJSON{u.ID, u.Handle, u.DisplayName, u.CreatedAt.UTC()}
}

type sessionJSON struct {
	Token     string    `json:"token,omitempty"`
	ExpiresAt time.Time `json:"expires_at"`
	User      userJSON  `json:"user"`
}

type apiKeyJSON struct {
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	Prefix     string     `json:"prefix"`
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt *time.Time `json:"last_used_at"`
}

func apiKeyOf(k apiKey) apiKeyJSON {
	j := apiKeyJSON{ID: k.ID, Name: k.Name, Prefix: k.Prefix, CreatedAt: k.CreatedAt.UTC()}
	if k.LastUsedAt != nil {
		t := k.LastUsedAt.UTC()
		j.LastUsedAt = &t
	}
	return j
}

type apiKeyCreatedJSON struct {
	apiKeyJSON
	Secret string `json:"secret"`
}

type friendJSON struct {
	User  api.UserRef `json:"user"`
	Since time.Time   `json:"since"`
	Net   api.Money   `json:"net"`
}

type friendRequestJSON struct {
	ID        string      `json:"id"`
	From      api.UserRef `json:"from"`
	To        api.UserRef `json:"to"`
	Status    string      `json:"status"`
	CreatedAt time.Time   `json:"created_at"`
}

func friendRequestOf(fr friendRequest) friendRequestJSON {
	return friendRequestJSON{fr.ID, fr.From, fr.To, fr.Status, fr.CreatedAt.UTC()}
}

type groupJSON struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Description string    `json:"description"`
	MemberCount int       `json:"member_count"`
	MyRole      string    `json:"my_role"`
	CreatedAt   time.Time `json:"created_at"`
}

func groupOf(g group) groupJSON {
	return groupJSON{g.ID, g.Name, g.Description, g.MemberCount, g.MyRole, g.CreatedAt.UTC()}
}

type groupMemberJSON struct {
	User     api.UserRef `json:"user"`
	Role     string      `json:"role"`
	JoinedAt time.Time   `json:"joined_at"`
}

func memberOf(m groupMember) groupMemberJSON {
	return groupMemberJSON{m.User, m.Role, m.JoinedAt.UTC()}
}

type groupWrite struct {
	Name        string  `json:"name"`
	Description *string `json:"description"`
}

func (h *handler) register(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Handle      string `json:"handle"`
		DisplayName string `json:"display_name"`
		Password    string `json:"password"`
		SessionMode string `json:"session_mode"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	if !validSessionMode(w, b.SessionMode) {
		return
	}
	u, sess, err := h.svc.register(r.Context(), api.ClientIP(r), b.Handle, b.DisplayName, b.Password)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeSession(w, http.StatusCreated, b.SessionMode, u, sess)
}

func (h *handler) login(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Handle      string `json:"handle"`
		Password    string `json:"password"`
		SessionMode string `json:"session_mode"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	if !validSessionMode(w, b.SessionMode) {
		return
	}
	// Checked before the limiter so arbitrary text never becomes a limiter key.
	if err := checkHandle(b.Handle); err != nil {
		writeError(w, r, err)
		return
	}
	if ok, retryAfter := h.loginLimit.Allow(b.Handle + "|" + api.ClientIP(r)); !ok {
		api.RateLimited(w, retryAfter)
		return
	}
	u, sess, err := h.svc.login(r.Context(), api.ClientIP(r), b.Handle, b.Password)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeSession(w, http.StatusOK, b.SessionMode, u, sess)
}

func validSessionMode(w http.ResponseWriter, mode string) bool {
	if mode == "" || mode == "cookie" || mode == "bearer" {
		return true
	}
	api.Validation(w, map[string]string{"session_mode": "must be cookie or bearer"})
	return false
}

func writeSession(w http.ResponseWriter, status int, mode string, u user, sess session) {
	body := sessionJSON{ExpiresAt: sess.ExpiresAt.UTC(), User: userOf(u)}
	if mode == "bearer" {
		body.Token = sess.Token
	} else {
		setSessionCookie(w, sess.Token, int(time.Until(sess.ExpiresAt).Seconds()))
	}
	api.WriteJSON(w, status, body)
}

// Secure even without TLS: the contract and the __Host- prefix require it, and browsers still
// send it to localhost.
func setSessionCookie(w http.ResponseWriter, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     api.SessionCookie,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

func (h *handler) logout(w http.ResponseWriter, r *http.Request) {
	if err := h.svc.logout(r.Context(), api.UserID(r.Context()), api.SessionID(r.Context())); err != nil {
		writeError(w, r, err)
		return
	}
	setSessionCookie(w, "", -1)
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) logoutAll(w http.ResponseWriter, r *http.Request) {
	var b struct {
		KeepCurrent bool `json:"keep_current"`
	}
	// The body is optional.
	if r.ContentLength != 0 && !api.Decode(w, r, &b) {
		return
	}
	userID := api.UserID(r.Context())
	if ok, retryAfter := h.logoutAllLimit.Allow(userID); !ok {
		api.RateLimited(w, retryAfter)
		return
	}
	keep := ""
	if b.KeepCurrent {
		keep = api.SessionID(r.Context())
	}
	if err := h.svc.logoutAll(r.Context(), userID, keep); err != nil {
		writeError(w, r, err)
		return
	}
	if !b.KeepCurrent {
		setSessionCookie(w, "", -1)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) me(w http.ResponseWriter, r *http.Request) {
	u, err := h.svc.user(r.Context(), api.UserID(r.Context()))
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, userOf(u))
}

func (h *handler) getPreferences(w http.ResponseWriter, r *http.Request) {
	p, err := h.svc.getPreferences(r.Context(), api.UserID(r.Context()))
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, p)
}

func (h *handler) putPreferences(w http.ResponseWriter, r *http.Request) {
	// RawMessage tells an absent field (nil) from an explicit null ("null").
	var b struct {
		Theme  json.RawMessage `json:"theme"`
		Mode   json.RawMessage `json:"mode"`
		Source json.RawMessage `json:"source"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	fields := map[string]string{}
	theme := nullableString(fields, "theme", b.Theme, themePattern.MatchString,
		"must be 1 to 32 lowercase letters, digits or hyphens, starting with a letter or digit")
	mode := nullableString(fields, "mode", b.Mode, func(s string) bool { return s == "light" || s == "dark" },
		"must be light, dark or null")
	var source *string
	if b.Source != nil {
		source = nullableString(fields, "source", b.Source, func(s string) bool { return s == "tui" || s == "gui" },
			"must be tui, gui or null")
	}
	if len(fields) > 0 {
		api.Validation(w, fields)
		return
	}
	p, err := h.svc.putPreferences(r.Context(), api.UserID(r.Context()), theme, mode, source)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, p)
}

func nullableString(fields map[string]string, name string, raw json.RawMessage, valid func(string) bool, rule string) *string {
	var s *string
	switch {
	case raw == nil:
		fields[name] = "required"
	case json.Unmarshal(raw, &s) != nil:
		fields[name] = "has the wrong type"
	case s != nil && !valid(*s):
		fields[name] = rule
	}
	return s
}

// Shares login's limits, so a stolen session cannot be used to guess the password.
func (h *handler) changePassword(w http.ResponseWriter, r *http.Request) {
	var b struct {
		CurrentPassword string `json:"current_password"`
		NewPassword     string `json:"new_password"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	ctx := r.Context()
	u, err := h.svc.user(ctx, api.UserID(ctx))
	if err != nil {
		writeError(w, r, err)
		return
	}
	if ok, retryAfter := h.loginLimit.Allow(u.Handle + "|" + api.ClientIP(r)); !ok {
		api.RateLimited(w, retryAfter)
		return
	}
	if err := h.svc.changePassword(ctx, api.ClientIP(r), u.ID, api.SessionID(ctx), b.CurrentPassword, b.NewPassword); err != nil {
		writeError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) listAPIKeys(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	keys, err := h.svc.listAPIKeys(r.Context(), api.UserID(r.Context()), p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WritePage(w, p, keys, apiKeyOf, func(k apiKeyJSON) string { return k.ID })
}

func (h *handler) createAPIKey(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Name string `json:"name"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	k, secret, err := h.svc.createAPIKey(r.Context(), api.UserID(r.Context()), b.Name)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusCreated, apiKeyCreatedJSON{apiKeyOf(k), secret})
}

func (h *handler) revokeAPIKey(w http.ResponseWriter, r *http.Request) {
	id, ok := api.ParseID(r.PathValue("keyId"))
	if !ok {
		api.NotFound(w)
		return
	}
	if err := h.svc.revokeAPIKey(r.Context(), api.UserID(r.Context()), id); err != nil {
		writeError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) listFriends(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	friends, err := h.svc.listFriends(r.Context(), api.UserID(r.Context()), p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WritePage(w, p, friends, func(f friend) friendJSON {
		return friendJSON{f.User, f.Since.UTC(), api.MoneyOf(f.Net)}
	}, func(f friendJSON) string { return f.User.ID })
}

func (h *handler) removeFriend(w http.ResponseWriter, r *http.Request) {
	id, ok := api.ParseID(r.PathValue("userId"))
	if !ok {
		api.NotFound(w)
		return
	}
	if err := h.svc.removeFriend(r.Context(), api.UserID(r.Context()), id); err != nil {
		writeError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) listFriendRequests(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	direction := r.URL.Query().Get("direction")
	if direction == "" {
		direction = "incoming"
	}
	reqs, err := h.svc.listFriendRequests(r.Context(), api.UserID(r.Context()), direction, p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WritePage(w, p, reqs, friendRequestOf, func(fr friendRequestJSON) string { return fr.ID })
}

func (h *handler) sendFriendRequest(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Handle string `json:"handle"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	fr, err := h.svc.sendFriendRequest(r.Context(), api.UserID(r.Context()), b.Handle)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusCreated, friendRequestOf(fr))
}

func (h *handler) respondFriendRequest(w http.ResponseWriter, r *http.Request) {
	decision := r.PathValue("decision")
	id, ok := api.ParseID(r.PathValue("requestId"))
	if !ok || (decision != "accept" && decision != "decline") {
		api.NotFound(w)
		return
	}
	fr, err := h.svc.respondFriendRequest(r.Context(), api.UserID(r.Context()), id, decision == "accept")
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, friendRequestOf(fr))
}

func (h *handler) listGroups(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	groups, err := h.svc.listGroups(r.Context(), api.UserID(r.Context()), p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WritePage(w, p, groups, groupOf, func(g groupJSON) string { return g.ID })
}

func (h *handler) createGroup(w http.ResponseWriter, r *http.Request) {
	var b groupWrite
	if !api.Decode(w, r, &b) {
		return
	}
	g, err := h.svc.createGroup(r.Context(), api.UserID(r.Context()), b.Name, b.Description)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusCreated, groupOf(g))
}

func (h *handler) getGroup(w http.ResponseWriter, r *http.Request) {
	id, ok := api.ParseID(r.PathValue("groupId"))
	if !ok {
		api.NotFound(w)
		return
	}
	g, err := h.svc.getGroup(r.Context(), api.UserID(r.Context()), id)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, groupOf(g))
}

func (h *handler) updateGroup(w http.ResponseWriter, r *http.Request) {
	id, ok := api.ParseID(r.PathValue("groupId"))
	if !ok {
		api.NotFound(w)
		return
	}
	var b groupWrite
	if !api.Decode(w, r, &b) {
		return
	}
	g, err := h.svc.updateGroup(r.Context(), api.UserID(r.Context()), id, b.Name, b.Description)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, groupOf(g))
}

func (h *handler) listMembers(w http.ResponseWriter, r *http.Request) {
	id, ok := api.ParseID(r.PathValue("groupId"))
	if !ok {
		api.NotFound(w)
		return
	}
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	members, err := h.svc.listMembers(r.Context(), api.UserID(r.Context()), id, p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WritePage(w, p, members, memberOf, func(m groupMemberJSON) string { return m.User.ID })
}

func (h *handler) addMember(w http.ResponseWriter, r *http.Request) {
	groupID, ok := api.ParseID(r.PathValue("groupId"))
	if !ok {
		api.NotFound(w)
		return
	}
	var b struct {
		UserID string `json:"user_id"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	userID, ok := api.ParseID(b.UserID)
	if !ok {
		api.Validation(w, map[string]string{"user_id": "must be a user id"})
		return
	}
	m, err := h.svc.addMember(r.Context(), api.UserID(r.Context()), groupID, userID)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusCreated, memberOf(m))
}

func (h *handler) removeMember(w http.ResponseWriter, r *http.Request) {
	groupID, ok1 := api.ParseID(r.PathValue("groupId"))
	userID, ok2 := api.ParseID(r.PathValue("userId"))
	if !ok1 || !ok2 {
		api.NotFound(w)
		return
	}
	if err := h.svc.removeMember(r.Context(), api.UserID(r.Context()), groupID, userID); err != nil {
		writeError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
