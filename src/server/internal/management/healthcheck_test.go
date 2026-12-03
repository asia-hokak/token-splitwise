package management

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHealthcheck(t *testing.T) {
	healthy := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	failing := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	})

	plain := httptest.NewServer(healthy)
	defer plain.Close()
	secure := httptest.NewTLSServer(healthy)
	defer secure.Close()
	down := httptest.NewServer(failing)
	defer down.Close()
	closed := httptest.NewServer(healthy)
	closedAddr := closed.Listener.Addr().String()
	closed.Close()

	addrOf := func(s *httptest.Server) string { return s.Listener.Addr().String() }
	allInterfaces := "0.0.0.0:" + addrOf(plain)[strings.LastIndex(addrOf(plain), ":")+1:]
	tls := map[string]string{"TS_TLS_CERT_FILE": "/c.pem", "TS_TLS_KEY_FILE": "/k.pem"}

	tests := []struct {
		name string
		env  map[string]string
		ok   bool
	}{
		{"http 200", map[string]string{"TS_HTTP_ADDR": addrOf(plain)}, true},
		{"0.0.0.0 probes loopback", map[string]string{"TS_HTTP_ADDR": allInterfaces}, true},
		{"https when both TLS vars set", merge(map[string]string{"TS_HTTP_ADDR": addrOf(secure)}, tls), true},
		{"http against a TLS listener fails", map[string]string{"TS_HTTP_ADDR": addrOf(secure)}, false},
		{"non-200 fails", map[string]string{"TS_HTTP_ADDR": addrOf(down)}, false},
		{"nothing listening fails", map[string]string{"TS_HTTP_ADDR": closedAddr}, false},
		{"bad address fails", map[string]string{"TS_HTTP_ADDR": "nonsense"}, false},
	}
	for _, tt := range tests {
		err := Healthcheck(getenvFrom(tt.env)) // deliberately without database URL or keys
		if (err == nil) != tt.ok {
			t.Errorf("%s: err = %v", tt.name, err)
		}
	}
}

func merge(a, b map[string]string) map[string]string {
	for k, v := range b {
		a[k] = v
	}
	return a
}
