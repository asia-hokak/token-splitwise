// Package management assembles the server and applies every cross-cutting policy from the
// domains' api.Route fields.
package management

import (
	"encoding/base64"
	"errors"
	"log/slog"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/proxy"
)

const defaultHTTPAddr = "127.0.0.1:8080"

// Config holds secrets (DatabaseURL, CredentialKey): never log or format it.
type Config struct {
	HTTPAddr       string
	PublicURL      string
	AllowedOrigins []string // includes PublicURL's origin, which the dashboard posts from
	DatabaseURL    string
	CredentialKey  []byte
	LogLevel       slog.Level
	TLSCertFile    string
	TLSKeyFile     string
	DashboardDir   string
	// Test-only: exact host:port pairs exempt from the upstream SSRF rules.
	UpstreamAllowInsecureHosts []string
	UpstreamHeaderTimeout      time.Duration
	UpstreamIdleTimeout        time.Duration
	UpstreamMaxDuration        time.Duration
}

func (c Config) TLS() bool { return c.TLSCertFile != "" }

// LoadConfig reports every problem, each naming its variable and never its value.
func LoadConfig(getenv func(string) string) (Config, error) {
	var errs []error
	bad := func(name, msg string) { errs = append(errs, errors.New(name+": "+msg)) }

	c := Config{
		HTTPAddr:     getenv("TS_HTTP_ADDR"),
		DatabaseURL:  getenv("TS_DATABASE_URL"),
		TLSCertFile:  getenv("TS_TLS_CERT_FILE"),
		TLSKeyFile:   getenv("TS_TLS_KEY_FILE"),
		DashboardDir: getenv("TS_DASHBOARD_DIR"),
	}

	if c.HTTPAddr == "" {
		c.HTTPAddr = defaultHTTPAddr
	}
	if _, port, err := net.SplitHostPort(c.HTTPAddr); err != nil || !validPort(port) {
		bad("TS_HTTP_ADDR", "must be host:port")
	}

	publicOrigin, ok := parseOrigin(getenv("TS_PUBLIC_URL"), true)
	if !ok {
		bad("TS_PUBLIC_URL", "required; must be an absolute http or https URL without credentials, query or fragment")
	} else {
		c.PublicURL = getenv("TS_PUBLIC_URL")
		c.AllowedOrigins = append(c.AllowedOrigins, publicOrigin)
	}

	for _, raw := range strings.Split(getenv("TS_ALLOWED_ORIGINS"), ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		origin, ok := parseOrigin(raw, false)
		if !ok {
			bad("TS_ALLOWED_ORIGINS", `each entry must be an exact origin scheme://host[:port] with no path or wildcard`)
			break
		}
		c.AllowedOrigins = append(c.AllowedOrigins, origin)
	}

	if c.DatabaseURL == "" {
		bad("TS_DATABASE_URL", "required")
	}

	key, err := base64.StdEncoding.DecodeString(getenv("TS_CREDENTIAL_ENCRYPTION_KEY"))
	if err != nil || len(key) != 32 {
		bad("TS_CREDENTIAL_ENCRYPTION_KEY", "required; must be standard base64 of exactly 32 bytes (openssl rand -base64 32)")
	} else {
		c.CredentialKey = key
	}

	switch v := getenv("TS_LOG_LEVEL"); v {
	case "", "info":
		c.LogLevel = slog.LevelInfo
	case "debug":
		c.LogLevel = slog.LevelDebug
	case "warn":
		c.LogLevel = slog.LevelWarn
	case "error":
		c.LogLevel = slog.LevelError
	default:
		bad("TS_LOG_LEVEL", "must be one of debug, info, warn, error")
	}

	// Body persistence is not implemented; silently ignoring "true" would mislead the operator.
	switch getenv("TS_PERSIST_REQUEST_BODIES") {
	case "", "false":
	case "true":
		bad("TS_PERSIST_REQUEST_BODIES", "request body persistence is not implemented; unset it or set it to false")
	default:
		bad("TS_PERSIST_REQUEST_BODIES", "must be true or false")
	}

	if raw := getenv("TS_UPSTREAM_ALLOW_INSECURE_HOSTS"); strings.TrimSpace(raw) != "" {
		for _, entry := range strings.Split(raw, ",") {
			entry = strings.TrimSpace(entry)
			if !validHostPort(entry) {
				bad("TS_UPSTREAM_ALLOW_INSECURE_HOSTS", "each entry must be an exact host:port with a port from 1 to 65535; no empty entries, wildcards, CIDR, scheme or path")
				c.UpstreamAllowInsecureHosts = nil
				break
			}
			c.UpstreamAllowInsecureHosts = append(c.UpstreamAllowInsecureHosts, entry)
		}
	}

	for _, d := range []struct {
		name string
		dst  *time.Duration
		def  time.Duration
	}{
		{"TS_UPSTREAM_HEADER_TIMEOUT", &c.UpstreamHeaderTimeout, proxy.DefaultHeaderTimeout},
		{"TS_UPSTREAM_IDLE_TIMEOUT", &c.UpstreamIdleTimeout, proxy.DefaultIdleTimeout},
		{"TS_UPSTREAM_MAX_DURATION", &c.UpstreamMaxDuration, proxy.DefaultMaxDuration},
	} {
		*d.dst = d.def
		if raw := getenv(d.name); raw != "" {
			if v, err := time.ParseDuration(raw); err == nil && v > 0 {
				*d.dst = v
			} else {
				bad(d.name, "must be a positive Go duration with a unit, such as 5m")
			}
		}
	}

	if (c.TLSCertFile == "") != (c.TLSKeyFile == "") {
		bad("TS_TLS_CERT_FILE", "TS_TLS_CERT_FILE and TS_TLS_KEY_FILE must be set together")
	}

	if len(errs) > 0 {
		return Config{}, errors.Join(errs...)
	}
	return c, nil
}

func validPort(s string) bool {
	n, err := strconv.Atoi(s)
	return err == nil && n >= 0 && n <= 65535
}

func validHostPort(s string) bool {
	host, port, err := net.SplitHostPort(s)
	if err != nil || host == "" {
		return false
	}
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 || port[0] == '0' {
		return false
	}
	if net.ParseIP(host) != nil {
		return true
	}
	for _, label := range strings.Split(host, ".") {
		if label == "" || len(label) > 63 {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !('a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || '0' <= c && c <= '9' || c == '-') {
				return false
			}
		}
	}
	return true
}

// parseOrigin never surfaces url.Parse errors: their text contains the value.
func parseOrigin(raw string, allowPath bool) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" ||
		u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" ||
		strings.Contains(u.Host, "*") {
		return "", false
	}
	if !allowPath && u.Path != "" {
		return "", false
	}
	port := u.Port()
	if port != "" && !validPort(port) {
		return "", false
	}
	host := u.Host
	if port == "443" && u.Scheme == "https" || port == "80" && u.Scheme == "http" {
		host = strings.TrimSuffix(host, ":"+port)
	}
	return strings.ToLower(u.Scheme + "://" + host), true
}
