package management

import (
	"bytes"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"
)

// Synthetic: base64 of 32 0x01 bytes.
const testKey = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="

func validEnv() map[string]string {
	return map[string]string{
		"TS_PUBLIC_URL":                "https://splitwise.example.org",
		"TS_DATABASE_URL":              "postgres://u:dbpass-sentinel@db:5432/ts",
		"TS_CREDENTIAL_ENCRYPTION_KEY": testKey,
	}
}

func getenvFrom(env map[string]string) func(string) string {
	return func(k string) string { return env[k] }
}

func TestLoadConfigDefaults(t *testing.T) {
	c, err := loadConfig(getenvFrom(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if c.HTTPAddr != "127.0.0.1:8080" || c.LogLevel != slog.LevelInfo || c.tls() || c.DashboardDir != "" {
		t.Errorf("defaults = %+v", c)
	}
	if len(c.CredentialKey) != 32 {
		t.Errorf("key length = %d", len(c.CredentialKey))
	}
	if !slices.Equal(c.AllowedOrigins, []string{"https://splitwise.example.org"}) {
		t.Errorf("allowed origins = %v, want only the public URL's origin", c.AllowedOrigins)
	}
	if c.UpstreamAllowInsecureHosts != nil {
		t.Errorf("insecure hosts = %v, want none", c.UpstreamAllowInsecureHosts)
	}
	if c.UpstreamHeaderTimeout != 300*time.Second || c.UpstreamIdleTimeout != 120*time.Second || c.UpstreamMaxDuration != time.Hour {
		t.Errorf("upstream timeouts = %v, %v, %v; want 300s, 120s, 1h", c.UpstreamHeaderTimeout, c.UpstreamIdleTimeout, c.UpstreamMaxDuration)
	}
	if c.TrustedProxies != nil {
		t.Errorf("trusted proxies = %v, want none", c.TrustedProxies)
	}
}

func TestLoadConfigTrustedProxies(t *testing.T) {
	env := validEnv()
	env["TS_TRUSTED_PROXIES"] = " 10.0.0.0/8 , 192.0.2.10,2001:db8::/32 ,::ffff:172.16.0.0/108, ::ffff:192.0.2.11, fe80::1%eth0, 10.1.2.3/16, 0.0.0.0/1, ::1 "
	c, err := loadConfig(getenvFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, p := range c.TrustedProxies {
		got = append(got, p.String())
	}
	want := []string{"10.0.0.0/8", "192.0.2.10/32", "2001:db8::/32", "172.16.0.0/12", "192.0.2.11/32", "fe80::1/128", "10.1.0.0/16", "0.0.0.0/1", "::1/128"}
	if !slices.Equal(got, want) {
		t.Errorf("trusted proxies = %v, want %v", got, want)
	}

	env["TS_TRUSTED_PROXIES"] = "  "
	if c, err := loadConfig(getenvFrom(env)); err != nil || c.TrustedProxies != nil {
		t.Errorf("blank TS_TRUSTED_PROXIES = %v, %v; want none", c.TrustedProxies, err)
	}
}

func TestLoadConfigValues(t *testing.T) {
	env := validEnv()
	env["TS_HTTP_ADDR"] = "0.0.0.0:9000"
	env["TS_PUBLIC_URL"] = "https://Splitwise.Example.org/base/"
	env["TS_ALLOWED_ORIGINS"] = " http://localhost:5173 , https://app.example:8443,"
	env["TS_LOG_LEVEL"] = "debug"
	env["TS_PERSIST_REQUEST_BODIES"] = "false"
	env["TS_TLS_CERT_FILE"] = "/run/tls/fullchain.pem"
	env["TS_TLS_KEY_FILE"] = "/run/tls/privkey.pem"
	env["TS_UPSTREAM_ALLOW_INSECURE_HOSTS"] = "127.0.0.1:18080, mock-upstream:8080,[::1]:9"
	env["TS_UPSTREAM_HEADER_TIMEOUT"] = "3s"
	env["TS_UPSTREAM_IDLE_TIMEOUT"] = "1m30s"
	env["TS_UPSTREAM_MAX_DURATION"] = "2h"
	c, err := loadConfig(getenvFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	wantOrigins := []string{"https://splitwise.example.org", "http://localhost:5173", "https://app.example:8443"}
	if !slices.Equal(c.AllowedOrigins, wantOrigins) {
		t.Errorf("origins = %v, want %v", c.AllowedOrigins, wantOrigins)
	}
	if !c.tls() || c.LogLevel != slog.LevelDebug || c.HTTPAddr != "0.0.0.0:9000" {
		t.Errorf("config = %+v", c)
	}
	if !slices.Equal(c.UpstreamAllowInsecureHosts, []string{"127.0.0.1:18080", "mock-upstream:8080", "[::1]:9"}) {
		t.Errorf("insecure hosts = %v", c.UpstreamAllowInsecureHosts)
	}
	if c.UpstreamHeaderTimeout != 3*time.Second || c.UpstreamIdleTimeout != 90*time.Second || c.UpstreamMaxDuration != 2*time.Hour {
		t.Errorf("upstream timeouts = %v, %v, %v; want 3s, 1m30s, 2h", c.UpstreamHeaderTimeout, c.UpstreamIdleTimeout, c.UpstreamMaxDuration)
	}
}

// The startup warning prints these entries, so they must be the guard's canonical form.
func TestLoadConfigStoresInsecureHostsAsTheGuardParsesThem(t *testing.T) {
	env := validEnv()
	env["TS_UPSTREAM_ALLOW_INSECURE_HOSTS"] = "Mock.:8080,[0:0::1]:9"
	c, err := loadConfig(getenvFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"mock.:8080", "[::1]:9"}; !slices.Equal(c.UpstreamAllowInsecureHosts, want) {
		t.Errorf("insecure hosts = %v, want %v", c.UpstreamAllowInsecureHosts, want)
	}
}

func TestLoadConfigRejects(t *testing.T) {
	tests := []struct {
		variable, value string
	}{
		{"TS_HTTP_ADDR", "no-port-here"},
		{"TS_HTTP_ADDR", "127.0.0.1:99999"},
		{"TS_PUBLIC_URL", ""},
		{"TS_PUBLIC_URL", "splitwise.example.org"},
		{"TS_PUBLIC_URL", "ftp://splitwise.example.org"},
		{"TS_PUBLIC_URL", "https://user:urlpass-sentinel@splitwise.example.org"},
		{"TS_PUBLIC_URL", "https://splitwise.example.org/?q=leak-sentinel"},
		{"TS_ALLOWED_ORIGINS", "*"},
		{"TS_ALLOWED_ORIGINS", "https://*.example.org"},
		{"TS_ALLOWED_ORIGINS", "https://app.example/path-sentinel"},
		{"TS_ALLOWED_ORIGINS", "http://localhost:5173,null"},
		{"TS_DATABASE_URL", ""},
		{"TS_CREDENTIAL_ENCRYPTION_KEY", ""},
		{"TS_CREDENTIAL_ENCRYPTION_KEY", "c2hvcnQta2V5LXNlbnRpbmVs"}, // 18 bytes
		{"TS_CREDENTIAL_ENCRYPTION_KEY", "not base64 key-sentinel!!"},
		{"TS_CREDENTIAL_ENCRYPTION_KEY", strings.TrimRight(testKey, "=")}, // unpadded
		{"TS_LOG_LEVEL", "verbose-sentinel"},
		{"TS_PERSIST_REQUEST_BODIES", "true"},
		{"TS_PERSIST_REQUEST_BODIES", "yes-sentinel"},
		{"TS_TLS_CERT_FILE", "/run/tls/only-cert-sentinel.pem"},
		{"TS_TLS_KEY_FILE", "/run/tls/only-key-sentinel.pem"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "mock-sentinel"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "127.0.0.1:0"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "127.0.0.1:65536"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "*.mock-sentinel:80"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "10.0.0.0/8:80"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "http://mock-sentinel:80"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "127.0.0.1:8080,,127.0.0.2:8080"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "ab-:8080"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "999:8080"},
		{"TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "127.1:8080"},
		{"TS_UPSTREAM_HEADER_TIMEOUT", "300"},
		{"TS_UPSTREAM_HEADER_TIMEOUT", "0s"},
		{"TS_UPSTREAM_IDLE_TIMEOUT", "-5s"},
		{"TS_UPSTREAM_IDLE_TIMEOUT", "soon-sentinel"},
		{"TS_TRUSTED_PROXIES", "proxy-sentinel"},
		{"TS_TRUSTED_PROXIES", "10.0.0.0/33"},
		{"TS_TRUSTED_PROXIES", "10.0.0.1,,10.0.0.2"},
		{"TS_TRUSTED_PROXIES", "10.0.0.1,"},
		{"TS_TRUSTED_PROXIES", "10.0.0.0/8:80"},
		{"TS_TRUSTED_PROXIES", "2001:db8::/129"},
		{"TS_TRUSTED_PROXIES", "10.0.0.1 10.0.0.2"},
		{"TS_TRUSTED_PROXIES", "0.0.0.0/0"},
		{"TS_TRUSTED_PROXIES", "::/0"},
		{"TS_TRUSTED_PROXIES", "::ffff:0:0/96"},
		{"TS_TRUSTED_PROXIES", "10.0.0.0/8,0.0.0.0/0,::1"},
		{"TS_UPSTREAM_MAX_DURATION", "3600"},
		{"TS_UPSTREAM_MAX_DURATION", "0s"},
		{"TS_UPSTREAM_MAX_DURATION", "-1h"},
		{"TS_UPSTREAM_MAX_DURATION", "forever-sentinel"},
	}
	for _, tt := range tests {
		t.Run(tt.variable+"="+tt.value, func(t *testing.T) {
			env := validEnv()
			env[tt.variable] = tt.value
			_, err := loadConfig(getenvFrom(env))
			if err == nil {
				t.Fatal("LoadConfig accepted an invalid value")
			}
			msg := err.Error()
			wantName := tt.variable
			if tt.variable == "TS_TLS_KEY_FILE" {
				wantName = "TS_TLS_CERT_FILE and TS_TLS_KEY_FILE"
			}
			if !strings.Contains(msg, wantName) {
				t.Errorf("error %q does not name %s", msg, wantName)
			}
			if tt.value != "" && strings.Contains(msg, tt.value) {
				t.Errorf("error %q contains the value", msg)
			}
			for _, secret := range []string{"dbpass-sentinel", testKey} {
				if strings.Contains(msg, secret) {
					t.Errorf("error %q leaks another variable's value", msg)
				}
			}
		})
	}
}

// Browsers omit a scheme's default port from Origin; keeping it would 403 every dashboard POST.
func TestLoadConfigDropsDefaultPortsFromOrigins(t *testing.T) {
	env := validEnv()
	env["TS_PUBLIC_URL"] = "https://splitwise.example.org:443/"
	env["TS_ALLOWED_ORIGINS"] = "http://localhost:80,https://app.example:8443,http://app.example:443"
	c, err := loadConfig(getenvFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"https://splitwise.example.org", "http://localhost", "https://app.example:8443", "http://app.example:443"}
	if !slices.Equal(c.AllowedOrigins, want) {
		t.Errorf("origins = %v, want %v", c.AllowedOrigins, want)
	}
}

// Behind a TLS-terminating proxy the server sees plain HTTP, but the public URL says https.
func TestHSTSFollowsTLSOrPublicURL(t *testing.T) {
	tests := []struct {
		publicURL string
		tls       bool
		want      bool
	}{
		{"https://splitwise.example.org", false, true},
		{"HTTPS://splitwise.example.org/base/", false, true},
		{"http://splitwise.example.org", false, false},
		{"http://localhost:8080", true, true},
	}
	for _, tt := range tests {
		env := validEnv()
		env["TS_PUBLIC_URL"] = tt.publicURL
		if tt.tls {
			env["TS_TLS_CERT_FILE"], env["TS_TLS_KEY_FILE"] = "/c.pem", "/k.pem"
		}
		c, err := loadConfig(getenvFrom(env))
		if err != nil {
			t.Fatal(err)
		}
		if got := c.hsts(); got != tt.want {
			t.Errorf("%s tls=%v: hsts = %v, want %v", tt.publicURL, tt.tls, got, tt.want)
		}
	}
}

// The session cookie is always Secure, so browsers drop it on a plain-http public host.
func TestWarnPlainHTTPPublicURL(t *testing.T) {
	tests := []struct {
		publicURL string
		warn      bool
	}{
		{"http://example.org", true},
		{"http://localhost:8080", false},
		{"http://127.0.0.1", false},
		{"http://127.3.4.5:8080/base/", false},
		{"http://[::1]:8080", false},
		{"https://example.org", false},
	}
	for _, tt := range tests {
		var logs bytes.Buffer
		warnPlainHTTPPublicURL(slog.New(slog.NewJSONHandler(&logs, nil)), tt.publicURL)
		if got := strings.Contains(logs.String(), `"level":"WARN"`); got != tt.warn {
			t.Errorf("%s: warned = %v, want %v; logs: %s", tt.publicURL, got, tt.warn, logs.String())
		}
		if tt.warn && !strings.Contains(logs.String(), `"host":"example.org"`) {
			t.Errorf("%s: warning does not name the host: %s", tt.publicURL, logs.String())
		}
	}
}

func TestLoadConfigUpstreamTestBaseURL(t *testing.T) {
	env := validEnv()
	if c, err := loadConfig(getenvFrom(env)); err != nil || c.UpstreamTestBaseURL != "" {
		t.Fatalf("unset: %q, %v; want none", c.UpstreamTestBaseURL, err)
	}
	env["TS_UPSTREAM_ALLOW_INSECURE_HOSTS"] = "127.0.0.1:18080,localhost:18081,[::1]:9,127.3.4.5:80"
	for _, ok := range []string{"http://127.0.0.1:18080", "http://LOCALHOST:18081/base", "http://[::1]:9", "http://127.3.4.5"} {
		env["TS_UPSTREAM_TEST_BASE_URL"] = ok
		if c, err := loadConfig(getenvFrom(env)); err != nil || c.UpstreamTestBaseURL != ok {
			t.Errorf("%s: %q, %v", ok, c.UpstreamTestBaseURL, err)
		}
	}

	for _, tc := range []struct{ value, allow, why string }{
		{"127.0.0.1:18080", "127.0.0.1:18080", "must be an absolute http or https URL"},
		{"ftp://127.0.0.1:18080", "127.0.0.1:18080", "must be an absolute http or https URL"},
		{"http://127.0.0.1:18080/?q=sentinel", "127.0.0.1:18080", "must be an absolute http or https URL"},
		{"http://127.0.0.1:18080/#sentinel", "127.0.0.1:18080", "must be an absolute http or https URL"},
		{"http://user:sentinel@127.0.0.1:18080", "127.0.0.1:18080", "must be an absolute http or https URL"},
		{"http://127.0.0.1:18082", "127.0.0.1:18080", "must also be listed in TS_UPSTREAM_ALLOW_INSECURE_HOSTS"},
		{"http://127.0.0.1:18080", "", "must also be listed in TS_UPSTREAM_ALLOW_INSECURE_HOSTS"},
		{"https://127.0.0.1", "127.0.0.1:80", "must also be listed in TS_UPSTREAM_ALLOW_INSECURE_HOSTS"},
		{"http://mock-upstream:8080", "mock-upstream:8080", "must be loopback"},
		{"http://10.0.0.1:8080", "10.0.0.1:8080", "must be loopback"},
		{"http://[::ffff:10.0.0.1]:8080", "[::ffff:10.0.0.1]:8080", "must be loopback"},
		{"http://api.anthropic.com:443", "api.anthropic.com:443", "must be loopback"},
	} {
		t.Run(tc.value, func(t *testing.T) {
			env := validEnv()
			env["TS_UPSTREAM_ALLOW_INSECURE_HOSTS"] = tc.allow
			env["TS_UPSTREAM_TEST_BASE_URL"] = tc.value
			_, err := loadConfig(getenvFrom(env))
			if err == nil || !strings.Contains(err.Error(), "TS_UPSTREAM_TEST_BASE_URL: ") || !strings.Contains(err.Error(), tc.why) {
				t.Fatalf("err = %v, want TS_UPSTREAM_TEST_BASE_URL %s", err, tc.why)
			}
			if strings.Contains(err.Error(), tc.value) || strings.Contains(err.Error(), "sentinel") {
				t.Errorf("error %q contains the value", err)
			}
		})
	}
}
