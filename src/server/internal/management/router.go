package management

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

const managementPrefix = "/api"

var probeMethods = []string{
	http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete,
}

// healthRoute reports nothing about dependencies, so it leaks nothing to anonymous callers.
var healthRoute = api.Route{
	Pattern: "GET /healthz",
	Auth:    api.Public,
	Handler: func(w http.ResponseWriter, _ *http.Request) {
		api.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	},
}

func newHandler(d *handlerDeps, routes []api.Route) (http.Handler, error) {
	mux := http.NewServeMux()
	for _, rt := range routes {
		pattern, err := d.checkRoute(rt)
		if err != nil {
			return nil, fmt.Errorf("route %q: %w", rt.Pattern, err)
		}
		mux.Handle(pattern, d.route(rt))
	}
	mux.Handle("/", d.fallback(mux))
	return d.base(mux), nil
}

func (d *handlerDeps) checkRoute(rt api.Route) (string, error) {
	method, p, ok := strings.Cut(rt.Pattern, " ")
	if !ok || method == "" || !strings.HasPrefix(p, "/") || p == "/" {
		return "", fmt.Errorf(`pattern must be "METHOD /path"`)
	}
	if p != "/healthz" && !strings.HasPrefix(p, "/v1/") {
		p = managementPrefix + p
	}
	switch {
	case rt.Handler == nil:
		return "", fmt.Errorf("nil handler")
	case rt.Auth == api.Session && d.sessionAuth == nil:
		return "", fmt.Errorf("session authenticator not wired")
	case rt.Auth == api.ProxyKey && d.proxyKeyAuth == nil:
		return "", fmt.Errorf("proxy key authenticator not wired")
	case rt.Auth != api.Public && rt.Auth != api.Session && rt.Auth != api.ProxyKey:
		return "", fmt.Errorf("unknown auth mode")
	case rt.Idempotent && rt.Auth == api.Public:
		return "", fmt.Errorf("idempotency keys are per user; route must be authenticated")
	case rt.Idempotent && d.pool == nil:
		return "", fmt.Errorf("idempotency store not wired")
	case rt.RateLimit != api.NoLimit && d.limiters[rt.RateLimit] == nil:
		return "", fmt.Errorf("unknown rate limit")
	case rt.RateLimit != api.NoLimit && rt.RateLimit != api.AuthLimit && rt.Auth == api.Public:
		return "", fmt.Errorf("per-user rate limit on a public route")
	}
	return method + " " + p, nil
}

func (d *handlerDeps) fallback(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isAPIPath(r.URL.Path) {
			if allow := allowedMethods(mux, r); len(allow) > 0 {
				w.Header().Set("Allow", strings.Join(allow, ", "))
				api.Error(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
				return
			}
			api.NotFound(w)
			return
		}
		if d.dashboard != nil && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			serveDashboard(d.dashboard, w, r)
			return
		}
		api.NotFound(w)
	})
}

// isAPIPath paths must never fall through to the dashboard's index.html.
func isAPIPath(p string) bool {
	for _, pre := range []string{managementPrefix, "/v1", "/healthz"} {
		if p == pre || strings.HasPrefix(p, pre+"/") {
			return true
		}
	}
	return false
}

// The "/" catch-all stops ServeMux from producing its own 405, so methods are probed.
func allowedMethods(mux *http.ServeMux, r *http.Request) []string {
	var allow []string
	for _, m := range probeMethods {
		probe := r.Clone(r.Context())
		probe.Method = m
		if _, pattern := mux.Handler(probe); pattern != "/" && pattern != "" {
			allow = append(allow, m)
		}
	}
	return allow
}
